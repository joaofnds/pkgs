import { expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	DeadLetter,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	MAX_PARKING_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	ManifestTopicInput,
	PermanentFailure,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { RedisStreamsBroker } from "../src";
import { RedisParkingOperator } from "../src/operator";
import { redisNow } from "../src/redis-parking-native";
import { BrokerHarness, REDIS_URL } from "./support/harness";
import { observedSlot, parkingOccupants } from "./support/parking-slot";
import { runtimeUser } from "./support/runtime-user";

const reclaim = { interval: 250, staggerMs: 0 };
const topics = [
	{
		name: "orders",
		subscriptions: [
			{
				name: "ship",
				namespace: "orders",
				parkingRetry: {
					maxAttempts: 1,
					maxPending: 2,
					initialMs: 2,
					maximumMs: 2,
					attemptTimeoutMs: 100,
					episodeTimeoutMs: 1000,
				},
			},
		],
	},
];
const childScript = join(__dirname, "support", "parking-worker.ts");

async function startWorker(
	h: BrokerHarness,
	username: string,
	password: string,
	workerTopics: readonly ManifestTopicInput[] = topics,
	url = REDIS_URL,
) {
	const child = spawn(process.execPath, [childScript], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const lines: string[][] = [];
	let stderr = "";
	child.stderr.on("data", (d) => {
		stderr += String(d);
	});
	const exited = once(child, "exit");
	const reader = createInterface({ input: child.stdout });
	reader.on("line", (line) => lines.push(JSON.parse(line)));
	child.stdin.end(
		JSON.stringify({
			worker: crypto.randomUUID(),
			registration: h.registration,
			manifest: { generation: h.manifest.generation, topics: workerTopics },
			redis: { url, username, password },
		}),
	);
	async function kill() {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exited;
		reader.close();
	}
	try {
		await waitFor(() => {
			if (child.exitCode !== null) throw new Error(stderr);
			return lines.some((row) => row[0] === "ready");
		});
		return { lines, kill, [Symbol.asyncDispose]: kill };
	} catch (cause) {
		await kill();
		throw cause;
	}
}

async function append(h: BrokerHarness, stream: string, payload: string) {
	const original = new Envelope({
		id: new EventId({ producer: "orders", value: payload }),
		dispatchedAt: new Date(),
		payload: new JsonCodec().encode(payload),
	}).toBytes();
	return String(
		await h.maint.xAdd(stream, "*", { payload: Buffer.from(original) }),
	);
}

async function landRetainedFrame(
	h: BrokerHarness,
	parking: Topic,
	operation: string,
) {
	const { key } = await observedSlot(
		h,
		h.addresses.parkingState(parking),
		operation,
	);
	const [saved, body] = await Promise.all([
		h.maint.hGet(key, "m"),
		h.maint.hGet(key, "b"),
	]);
	if (!saved || !body) throw new Error("missing retained parking frame");
	return String(
		await h.maint.xAdd(h.stream(parking), JSON.parse(String(saved)).target, {
			payload: body,
			"flume-park-source": operation,
		}),
	);
}

it("retains two refused parking decisions across actual worker death and thirty seconds of sink refusal, and admits one observed repair trial", async () => {
	await using h = await BrokerHarness.start({ topics, reclaim });
	const member = h.manifest.topics[0].subscriptions[0];
	const stream = h.stream(member.topic),
		sink = h.stream(member.parking),
		state = h.addresses.parkingState(member.parking),
		group = h.addresses.group(member, "");
	const op = new RedisParkingOperator(
		h.maint,
		h.manifest,
		h.registration,
		reclaim,
	);
	const user = await runtimeUser(h.maint, h.manifest, h.registration);
	const credentials = {
		url: REDIS_URL,
		username: user.username,
		password: user.password,
	};
	const raw = createClient(credentials);
	await raw.connect();
	const updateRights = (sinkAllowed: boolean) =>
		h.maint.sendCommand([
			"ACL",
			"SETUSER",
			user.username,
			"clearselectors",
			...h.addresses.parkingSelectors([member]),
			`(+xadd ~${stream}${sinkAllowed ? ` ~${sink}` : ""})`,
		]);
	const publish = (p: string) => append(h, stream, p);
	try {
		await updateRights(false);
		await expect(
			raw.xAdd(sink, "*", { payload: "unauthorized" }),
		).rejects.toThrow("NOPERM");
		await expect(
			raw.hSet(`${state}-unrelated`, "fake", "simulation"),
		).rejects.toThrow("NOPERM");
		await using first = await startWorker(h, user.username, user.password);
		const a = await publish("a");
		await waitFor(
			async () => (await op.inspect(member, "live", a))?.issue === "permission",
		);
		const firstIncident = await op.incident(member);
		if (!firstIncident) throw new Error("missing exhaustion incident");
		expect(firstIncident).toMatchObject({
			level: "error",
			status: "open",
			operation: `live:${a}`,
			issue: "permission",
		});
		const healthy = await publish("healthy");
		await waitFor(() => first.lines.some((row) => row[1] === "healthy"));
		await waitFor(
			async () =>
				!(await h.maint.xPendingRange(stream, group, healthy, healthy, 1))
					.length,
		);
		const b = await publish("b");
		await waitFor(
			async () => (await op.inspect(member, "live", b))?.issue === "permission",
		);
		await first.kill();
		const states = await Promise.all(
			[a, b].map((id) => op.inspect(member, "live", id)),
		);
		expect(states.map((row) => row?.attempts)).toEqual([1, 1]);
		const token = states[0]?.token;
		if (!token) throw new Error("missing parked reservation token");
		await using replacement = await startWorker(
			h,
			user.username,
			user.password,
		);
		expect((await op.incident(member))?.id).toBe(firstIncident?.id);
		const deniedSince = performance.now();
		const pinned = await publish("healthy");
		await waitFor(() =>
			replacement.lines.some(
				(row) => row[0] === "health" && row[1] === "stalled",
			),
		);
		await waitFor(() => performance.now() - deniedSince >= 30000, {
			timeout: 34000,
		});
		expect(
			(await h.maint.xPendingRange(stream, group, pinned, pinned, 1)).length,
		).toBe(0);
		expect((await h.maint.xInfoGroups(stream))[0].lag).toBe(1);
		for (const id of [a, b])
			expect(
				(await h.maint.xPendingRange(stream, group, id, id, 1))[0]
					.deliveriesCounter,
			).toBe(1);
		expect(replacement.lines).toContainEqual(["health", "stalled"]);
		expect(replacement.lines.filter((row) => row[0] === "invoke")).toEqual([]);
		expect(await h.maint.xLen(sink)).toBe(0);
		await expect(
			op.retryAfterRecovery(member, "live", a, token),
		).rejects.toMatchObject({ reason: "refused" });
		expect((await op.inspect(member, "live", a))?.token).toBe(token);
		await updateRights(true);
		await op.retryAfterRecovery(member, "live", a, token);
		await expect(
			op.retryAfterRecovery(member, "live", a, token),
		).rejects.toMatchObject({ reason: "refused" });
		await h.makePendingEligible("orders", group);
		await waitFor(
			async () => !(await h.maint.xPendingRange(stream, group, a, a, 1)).length,
		);
		const parked = await h.entries(member.parking);
		const recovered = parked
			.map((row) => DeadLetter.parse(row.payload))
			.find(
				(row) =>
					row.originalId ===
					new EventId({ producer: "orders", value: "a" }).key(),
			);
		expect(recovered?.details).toMatchObject({
			deliveryCount: 1,
			handlerInvoked: true,
			source: { cause: "permanent-failure" },
		});
		expect(
			replacement.lines.some((row) => row[1] === "a" || row[1] === "b"),
		).toBe(false);
		await waitFor(
			() =>
				replacement.lines.filter((row) => row[0] === "health").at(-1)?.[1] ===
				"running",
		);
		expect((await op.inspect(member, "live", b))?.attempts).toBe(1);
		expect(await op.incident(member)).toEqual(firstIncident);
		expect(
			[...first.lines, ...replacement.lines].filter((r) => r[0] === "incident"),
		).toEqual([["incident", "error", firstIncident?.id]]);
		await waitFor(
			async () => (await op.inspect(member, "live", a)) === undefined,
		);
	} finally {
		await raw.close();
		await user.close();
	}
}, 45000);

it("parks on the same worker once a sink refused for thirty seconds returns inside its default episode", async () => {
	const defaultRetryTopics = [
		{ name: "orders", subscriptions: [{ name: "ship", namespace: "orders" }] },
	];
	await using h = await BrokerHarness.start({
		topics: defaultRetryTopics,
		reclaim,
	});
	const member = h.manifest.topics[0].subscriptions[0];
	const stream = h.stream(member.topic),
		sink = h.stream(member.parking),
		group = h.addresses.group(member, "");
	const op = new RedisParkingOperator(
		h.maint,
		h.manifest,
		h.registration,
		reclaim,
	);
	const user = await runtimeUser(h.maint, h.manifest, h.registration);
	const updateRights = (sinkAllowed: boolean) =>
		h.maint.sendCommand([
			"ACL",
			"SETUSER",
			user.username,
			"clearselectors",
			...h.addresses.parkingSelectors([member]),
			`(+xadd ~${stream}${sinkAllowed ? ` ~${sink}` : ""})`,
		]);
	const pending = async (id: string) =>
		(await h.maint.xPendingRange(stream, group, id, id, 1)).length;
	try {
		await updateRights(false);
		await using worker = await startWorker(
			h,
			user.username,
			user.password,
			defaultRetryTopics,
		);
		const settles = async (payload: string) => {
			const id = await append(h, stream, payload);
			await waitFor(() =>
				worker.lines.some((row) => row[0] === "invoke" && row[1] === payload),
			);
			await waitFor(async () => (await pending(id)) === 0);
		};
		const a = await append(h, stream, "a");
		await waitFor(
			async () => (await op.inspect(member, "live", a))?.issue === "permission",
		);
		const refusedSince = performance.now();
		await settles("healthy");
		await waitFor(() => performance.now() - refusedSince >= 30000, {
			timeout: 34000,
		});
		await settles("healthy-late");

		expect(await h.maint.xLen(sink)).toBe(0);
		expect(await pending(a)).toBe(1);

		await updateRights(true);
		await waitFor(async () => (await pending(a)) === 0, { timeout: 45000 });

		const parked = (await h.entries(member.parking)).map((row) =>
			DeadLetter.parse(row.payload),
		);
		expect(parked.map((row) => row.originalId)).toEqual([
			new EventId({ producer: "orders", value: "a" }).key(),
		]);
		expect(worker.lines.filter((row) => row[1] === "a")).toEqual([
			["invoke", "a"],
		]);
		expect(worker.lines.filter((row) => row[0] === "incident")).toEqual([]);
		expect(worker.lines).not.toContainEqual(["health", "stalled"]);
	} finally {
		await user.close();
	}
}, 100000);

it("automatically reaps the maximum-size confirmed frame and quota after the acknowledgement reply is lost", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		transport: { settlement: { timeoutMs: 250 } },
		members: [{ name: "ship", namespace: "orders", maxAttempts: 1 }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		group = h.addresses.group(member, "");
	const id = new EventId({
		producer: "\u0000".repeat(256),
		value: "\u0001".repeat(256),
	});
	const body = new Envelope({
		id,
		payload: new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff),
		dispatchedAt: new Date(),
	}).toBytes();
	const native = String(
		await h.maint.xAdd(stream, "*", { payload: Buffer.from(body) }),
	);
	await h.maint.xReadGroup(group, "offline", [{ key: stream, id: ">" }]);
	await h.makePendingEligible("orders", group);
	const probe = new FakeProbe(),
		app = new Flume({
			broker: h.broker,
			namespace: "orders",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
	let calls = 0;
	app.on(member, {
		async handle() {
			calls++;
		},
	});
	const op = new RedisParkingOperator(h.maint, h.manifest, h.registration, {
		interval: 250,
	});
	const lost = proxy.dropRepliesAfter("XACK");
	try {
		await app.start();
		await lost;
		await waitFor(() => probe.ackFailedCalls.length === 1);
		expect(calls).toBe(0);
		expect(probe.deadLetteredCalls).toHaveLength(0);
		const [entry] = await h.entries(member.parking);
		expect(entry.payload.byteLength).toBeLessThanOrEqual(
			MAX_PARKING_FRAME_BYTES,
		);
		const parked = DeadLetter.parse(entry.payload);
		expect(parked.body).toEqual(body);
		expect(parked.details).toMatchObject({
			deliveryCount: 2,
			handlerInvoked: false,
			source: { cause: "attempts-exhausted" },
		});
		expect((await h.maint.xPending(stream, group)).pending).toBe(0);
		await waitFor(
			async () => (await op.inspect(member, "live", native)) === undefined,
		);
		const state = h.addresses.parkingState(member.parking);
		expect(await parkingOccupants(h, state)).not.toContain(`live:${native}`);
	} finally {
		proxy.resume();
		await app.stop();
	}
});

it("frees each acknowledged delivery's parking slot within its acknowledgement", async () => {
	const [subscription] = topics[0].subscriptions;
	await using h = await BrokerHarness.start({
		topics: [
			{
				...topics[0],
				subscriptions: [{ ...subscription, execution: { slots: 1 } }],
			},
		],
		reclaim,
	});
	const member = h.manifest.topics[0].subscriptions[0],
		state = h.addresses.parkingState(member.parking),
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "orders",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	app.on(member, { async handle() {} });
	await app.start();
	try {
		await app.emit(member.topic.name, "first");
		await app.emit(member.topic.name, "second");
		await app.emit(member.topic.name, "third");

		await waitFor(() => probe.processedCalls.length === 3);

		expect(await parkingOccupants(h, state)).toEqual([null, null]);
	} finally {
		await app.stop();
	}
});

it("holds the source before a handler call while durable parking authority is unavailable", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "ship", namespace: "orders" }],
		healthCheckInterval: 25,
	});
	const member = h.manifest.topics[0].subscriptions[0],
		group = h.addresses.group(member, ""),
		state = h.addresses.parkingState(member.parking);
	const app = new Flume({
		broker: h.broker,
		namespace: "orders",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	let calls = 0;
	const health = app.on(member, {
		async handle() {
			calls++;
		},
	});
	await app.start();
	await h.maint.rename(state, `${state}:saved`);
	try {
		await app.emit("orders", "healthy");
		await waitFor(() => health.state.status === "stalled");
		expect(calls).toBe(0);
		expect(await h.maint.xLen(h.stream(member.topic))).toBe(1);
		await h.maint.rename(`${state}:saved`, state);
		await h.makePendingEligible("orders", group);
		await waitFor(() => calls === 1 && health.state.status === "running");
	} finally {
		await app.stop();
	}
});

it.each(["overtaken", "occupied"])(
	"recovers an %s parking ID only after the affected authenticated publisher completes a fresh round trip",
	async (position) => {
		await using h = await BrokerHarness.start({ topics, reclaim });
		const member = h.manifest.topics[0].subscriptions[0],
			op = new RedisParkingOperator(
				h.maint,
				h.manifest,
				h.registration,
				reclaim,
			);
		const group = h.addresses.group(member, ""),
			stream = h.stream(member.topic);
		const u = await runtimeUser(h.maint, h.manifest, h.registration);
		using proxy = await FaultProxy.start(REDIS_URL);
		const worker = new RedisStreamsBroker({
			manifest: h.manifest,
			registration: h.registration,
			reclaim,
			redis: { url: proxy.url, username: u.username, password: u.password },
			readTimeout: 25,
			transport: { settlement: { timeoutMs: 250 } },
		});
		const probe = new FakeProbe(),
			app = new Flume({
				broker: worker,
				namespace: "orders",
				clock: new SystemClock(),
				codec: new JsonCodec(),
				probe,
			});
		let calls = 0;
		app.on(member, {
			async handle() {
				calls++;
				throw new PermanentFailure("irreversible");
			},
		});
		try {
			await worker.connect();
			await app.start();
			const paused = proxy.stallOn("flume-park-source");
			await app.emit("orders", "original");
			await waitForResult(paused, "unresolved native parking submission");
			const [entry] = await h.entries(member.topic);
			await waitFor(() => probe.settlementFailedCalls.length > 0);
			proxy.resume();
			const status = await op.inspect(member, "live", entry.id);
			if (!status?.token) throw new Error("missing reservation");
			expect(status).toMatchObject({
				attempts: 1,
				issue: "unknown",
				principal: u.username,
			});
			expect(await h.maint.xLen(h.stream(member.parking))).toBe(0);
			await expect(
				op.retryAfterRecovery(member, "live", entry.id, status.token),
			).rejects.toMatchObject({ reason: "refused" });
			await waitFor(() => worker.lifetime.state.status === "running");
			const nonce = await op.issueChallenge(
				member,
				"live",
				entry.id,
				status.token,
			);
			await expect(
				h.broker.proveParkingRecovery(member, "live", entry.id, nonce),
			).rejects.toThrow();
			const dropped = proxy.dropRepliesAfter("flume-park-source");
			const denied = worker
				.proveParkingRecovery(member, "live", entry.id, nonce)
				.catch((error) => error);
			await waitForResult(
				dropped,
				"challenge reached Redis while replies were lost",
			);
			expect(await denied).toBeInstanceOf(Error);
			await expect(
				op.retryAfterRecovery(member, "live", entry.id, status.token),
			).rejects.toMatchObject({ reason: "refused" });
			proxy.resume();
			await waitFor(() => worker.lifetime.state.status === "running");
			const sink = h.stream(member.parking);
			const key = h.addresses.parkingState(member.parking);
			const saved = await h.maint.hGet(
				(await observedSlot(h, key, `live:${entry.id}`)).key,
				"m",
			);
			if (!saved) throw new Error("missing unresolved parking target");
			const target = JSON.parse(String(saved)).target;
			if (position === "occupied")
				await h.maint.xAdd(sink, target, {
					payload: "other",
					"flume-park-source": "other",
				});
			if (position === "overtaken") {
				// A read opened before publisher recovery can still own the next
				// entry in Redis, then refuse dispatch on its retired writer.
				await waitForResult(
					proxy.stallOn("$10\r\nXREADGROUP\r\n"),
					"a new read after the parking publisher recovered",
				);
				proxy.resume();
				await app.emit("orders", "next-original");
				await waitFor(() => probe.deadLetteredCalls.length === 1);
				const [next] =
					(await h.maint.xRevRange(sink, "+", "-", { COUNT: 1 })) ?? [];
				expect(String(next.id)).not.toBe(target);
				expect(String(next.message["flume-park-source"])).toMatch(/^live:/);
			}
			const fresh = await op.issueChallenge(
				member,
				"live",
				entry.id,
				status.token,
			);
			await worker.proveParkingRecovery(member, "live", entry.id, fresh);
			if (position === "overtaken") {
				using adminProxy = await FaultProxy.start(REDIS_URL);
				const adminClient = createClient({ url: adminProxy.url, RESP: 2 });
				await adminClient.connect();
				try {
					const delayedOp = new RedisParkingOperator(
						adminClient,
						h.manifest,
						h.registration,
						reclaim,
					);
					const held = adminProxy.stallOn("$6\r\nmemory\r\n");
					const late = delayedOp
						.retryAfterRecovery(member, "live", entry.id, status.token)
						.catch((e) => e);
					await waitForResult(
						held,
						"memory observation after worker challenge",
					);
					await Bun.sleep(5100);
					adminProxy.resume();
					expect(await late).toBeInstanceOf(Error);
					expect((await op.inspect(member, "live", entry.id))?.token).toBe(
						status.token,
					);
					const renewed = await op.issueChallenge(
						member,
						"live",
						entry.id,
						status.token,
					);
					await worker.proveParkingRecovery(member, "live", entry.id, renewed);
				} finally {
					adminProxy.resume();
					await adminClient.close();
				}
			}
			await op.retryAfterRecovery(member, "live", entry.id, status.token);
			await expect(
				op.retryAfterRecovery(member, "live", entry.id, status.token),
			).rejects.toMatchObject({ reason: "refused" });
			await h.makePendingEligible("orders", group);
			const expectedInvocations = position === "overtaken" ? 2 : 1;
			await waitFor(
				() => probe.deadLetteredCalls.length === expectedInvocations,
			);
			expect(calls).toBe(expectedInvocations);
			expect((await h.maint.xPending(stream, group)).pending).toBe(0);
			const sinkRows = (await h.maint.xRange(sink, "-", "+")) ?? [];
			expect(
				sinkRows.filter(
					(row) =>
						String(row.message["flume-park-source"]) === `live:${entry.id}`,
				),
			).toHaveLength(1);
			expect(String(sinkRows.at(-1)?.message["flume-park-source"])).toBe(
				`live:${entry.id}`,
			);
			expect(sinkRows).toHaveLength(2);
		} finally {
			proxy.resume();
			await app.stop();
			await worker.close();
			await u.close();
		}
	},
);

it.each(["xinfo-denied", "missing", "wrong-type"])(
	"charges a parking attempt and verifies repair when sink inspection is %s",
	async (fault) => {
		await using h = await BrokerHarness.start({ topics, reclaim });
		const member = h.manifest.topics[0].subscriptions[0];
		const stream = h.stream(member.topic);
		const sink = h.stream(member.parking);
		const group = h.addresses.group(member, "");
		const op = new RedisParkingOperator(
			h.maint,
			h.manifest,
			h.registration,
			reclaim,
		);
		const u = await runtimeUser(h.maint, h.manifest, h.registration);
		try {
			await using worker = await startWorker(h, u.username, u.password);
			if (fault === "xinfo-denied")
				await h.maint.sendCommand([
					"ACL",
					"SETUSER",
					u.username,
					"-xinfo|stream",
				]);
			else {
				await h.maint.rename(sink, `${sink}:saved`);
				if (fault === "wrong-type") await h.maint.set(sink, "wrong");
			}
			const id = await append(h, stream, "first");
			const issue = fault === "xinfo-denied" ? "permission" : "missing";
			await waitFor(
				async () => (await op.inspect(member, "live", id))?.issue === issue,
			);
			// The worker's report writes the state the operator calls below WATCH.
			await waitFor(() => worker.lines.some((line) => line[0] === "incident"));
			const row = await op.inspect(member, "live", id);
			if (!row?.token) throw new Error("missing durable attempt token");
			expect(row).toMatchObject({
				attempts: 1,
				totalAttempts: 1,
				principal: u.username,
			});
			const incident = await op.incident(member);
			expect(incident).toMatchObject({
				status: "open",
				operation: `live:${id}`,
				issue,
			});
			await Bun.sleep(110);
			await expect(
				op.retryAfterRecovery(member, "live", id, row.token),
			).rejects.toThrow();
			expect((await op.inspect(member, "live", id))?.token).toBe(row.token);
			if (fault === "xinfo-denied")
				await h.maint.sendCommand([
					"ACL",
					"SETUSER",
					u.username,
					"+xinfo|stream",
				]);
			else await h.maint.rename(`${sink}:saved`, sink);
			await op.retryAfterRecovery(member, "live", id, row.token);
			await h.makePendingEligible("orders", group);
			await waitFor(
				async () => (await h.maint.xPending(stream, group)).pending === 0,
			);
			expect(await h.maint.xLen(sink)).toBe(1);
			expect(worker.lines.filter((row) => row[0] === "invoke")).toHaveLength(1);
			if (fault === "xinfo-denied") {
				await waitFor(
					async () => (await op.inspect(member, "live", id)) === undefined,
				);
				await h.maint.rename(sink, `${sink}:saved`);
				const next = await append(h, stream, "second");
				await waitFor(
					async () =>
						(await op.inspect(member, "live", next))?.issue === "missing",
				);
				const nextIncident = await op.incident(member);
				expect(nextIncident?.id).not.toBe(incident?.id);
				expect(nextIncident).toMatchObject({
					status: "open",
					operation: `live:${next}`,
					issue: "missing",
				});
			}
		} finally {
			await u.close();
		}
	},
);

it("confirms a refused episode's record already at its parking ID instead of starting a repair trial", async () => {
	await using h = await BrokerHarness.start({ topics, reclaim });
	const member = h.manifest.topics[0].subscriptions[0];
	const stream = h.stream(member.topic),
		sink = h.stream(member.parking),
		group = h.addresses.group(member, "");
	const admin = createClient({ url: REDIS_URL, RESP: 2 });
	await admin.connect();
	const op = new RedisParkingOperator(
		admin,
		h.manifest,
		h.registration,
		reclaim,
	);
	const u = await runtimeUser(h.maint, h.manifest, h.registration);
	try {
		await using worker = await startWorker(h, u.username, u.password);
		await h.maint.rename(sink, `${sink}:saved`);
		const id = await append(h, stream, "first");
		await waitFor(
			async () => (await op.inspect(member, "live", id))?.issue === "missing",
		);
		await waitFor(() => worker.lines.some((line) => line[0] === "incident"));
		const refused = await op.inspect(member, "live", id);
		await waitFor(
			async () =>
				redisNow(await h.maint.sendCommand(["TIME"])) >=
				Number(refused?.untilMs),
		);
		await h.maint.rename(`${sink}:saved`, sink);
		const landed = await landRetainedFrame(h, member.parking, `live:${id}`);

		await op.retryAfterRecovery(member, "live", id, String(refused?.token));
		await h.makePendingEligible("orders", group);
		await waitFor(
			async () => (await h.maint.xPending(stream, group)).pending === 0,
		);

		expect((await h.entries(member.parking)).map((e) => e.id)).toEqual([
			landed,
		]);
	} finally {
		await admin.close();
		await u.close();
	}
});

it("leaves a burst unread across replica restart at one durable slot and dispatches it in order after confirmed repair", async () => {
	const memberInput = topics[0].subscriptions[0];
	const one = [
		{
			name: "orders",
			subscriptions: [
				{
					...memberInput,
					execution: { slots: 1 },
					maxAttempts: 1,
					parkingRetry: { ...memberInput.parkingRetry, maxPending: 1 },
				},
			],
		},
	];
	await using h = await BrokerHarness.start({ topics: one, reclaim });
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.topic),
		sink = h.stream(m.parking),
		group = h.addresses.group(m, "");
	const op = new RedisParkingOperator(
		h.maint,
		h.manifest,
		h.registration,
		reclaim,
	);
	const u = await runtimeUser(h.maint, h.manifest, h.registration);
	try {
		await h.maint.sendCommand([
			"ACL",
			"SETUSER",
			u.username,
			"clearselectors",
			...h.addresses.parkingSelectors([m]),
			`(+xadd ~${stream})`,
		]);
		await using worker = await startWorker(h, u.username, u.password, one);
		const original = await append(h, stream, "permanent");
		await waitFor(
			async () =>
				(await op.inspect(m, "live", original))?.issue === "permission",
		);
		await worker.kill();
		const burst = Array.from({ length: 8 }, (_, i) => `healthy-${i}`);
		for (const v of burst) await append(h, stream, v);
		await using replica = await startWorker(h, u.username, u.password, one);
		await waitFor(() =>
			replica.lines.some((r) => r[0] === "health" && r[1] === "stalled"),
		);
		await h.makePendingEligible("orders", group);
		await Bun.sleep(750);
		expect((await h.maint.xInfoGroups(stream))[0]).toMatchObject({
			lag: 8,
			pending: 1,
		});
		expect(
			(await h.maint.xPendingRange(stream, group, "-", "+", 2))[0]
				.deliveriesCounter,
		).toBe(1);
		expect(replica.lines.filter((r) => r[0] === "invoke")).toHaveLength(0);
		const decision = await op.inspect(m, "live", original);
		if (!decision?.token) throw new Error("missing decision");
		await h.maint.sendCommand([
			"ACL",
			"SETUSER",
			u.username,
			`(+xadd ~${sink})`,
		]);
		await op.retryAfterRecovery(m, "live", original, decision.token);
		await waitFor(
			() => replica.lines.filter((r) => r[0] === "invoke").length === 8,
		);
		expect(
			replica.lines.filter((r) => r[0] === "invoke").map((r) => r[1]),
		).toEqual(burst);
		await waitFor(
			async () => (await h.maint.xPending(stream, group)).pending === 0,
		);
		expect(await op.inspect(m, "live", original)).toBeUndefined();
		expect(await op.incident(m)).toMatchObject({
			status: "resolved",
			level: "error",
		});
		expect(await h.maint.xLen(sink)).toBe(1);
	} finally {
		await u.close();
	}
});

it("a worker killed after native parked acknowledgement leaves the next worker a free durable slot", async () => {
	const m = topics[0].subscriptions[0];
	const one = [
		{
			name: "orders",
			subscriptions: [
				{
					...m,
					execution: { slots: 1 },
					parkingRetry: { ...m.parkingRetry, maxPending: 1 },
				},
			],
		},
	];
	await using h = await BrokerHarness.start({ topics: one, reclaim });
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		group = h.addresses.group(member, "");
	const op = new RedisParkingOperator(
		h.maint,
		h.manifest,
		h.registration,
		reclaim,
	);
	const u = await runtimeUser(h.maint, h.manifest, h.registration);
	using proxy = await FaultProxy.start(REDIS_URL);
	try {
		await using old = await startWorker(
			h,
			u.username,
			u.password,
			one,
			proxy.url,
		);
		const lost = proxy.dropRepliesAfter("XACK");
		const id = await append(h, stream, "permanent");
		await waitForResult(lost, "lost parked acknowledgement");
		await old.kill();
		expect((await h.maint.xPending(stream, group)).pending).toBe(0);
		await using next = await startWorker(h, u.username, u.password, one);
		await append(h, stream, "healthy-successor");
		await waitFor(() =>
			next.lines.some((r) => r[0] === "invoke" && r[1] === "healthy-successor"),
		);
		await waitFor(
			async () => (await op.inspect(member, "live", id)) === undefined,
		);
		expect(await h.maint.xLen(h.stream(member.parking))).toBe(1);
	} finally {
		proxy.resume();
		await u.close();
	}
});

it("starts a queued decision's episode on its first actual attempt after both original workers die", async () => {
	const m = topics[0].subscriptions[0];
	const queued = [
		{
			name: "orders",
			subscriptions: [
				{
					...m,
					execution: { slots: 1 },
					parkingRetry: {
						...m.parkingRetry,
						attemptTimeoutMs: 1800,
						episodeTimeoutMs: 2000,
					},
				},
			],
		},
	];
	await using h = await BrokerHarness.start({ topics: queued, reclaim });
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		group = h.addresses.group(member, "");
	const op = new RedisParkingOperator(
		h.maint,
		h.manifest,
		h.registration,
		reclaim,
	);
	const u = await runtimeUser(h.maint, h.manifest, h.registration);
	using proxy = await FaultProxy.start(REDIS_URL);
	try {
		await using old = await startWorker(
			h,
			u.username,
			u.password,
			queued,
			proxy.url,
		);
		const blocked = proxy.stallOn("flume-park-source");
		const first = await append(h, stream, "first");
		await waitForResult(blocked, "first parking writer held");
		await using second = await startWorker(h, u.username, u.password, queued);
		const id = await append(h, stream, "queued");
		await waitFor(
			async () => (await op.inspect(member, "live", id))?.attempts === 0,
		);
		await old.kill();
		await second.kill();
		await Bun.sleep(2100);
		expect(await op.inspect(member, "live", id)).toMatchObject({
			attempts: 0,
			totalAttempts: 0,
		});
		expect((await op.inspect(member, "live", id))?.ends).toBeUndefined();
		await h.makePendingEligible("orders", group);
		await using replacement = await startWorker(
			h,
			u.username,
			u.password,
			queued,
		);
		await waitFor(
			async () => (await h.maint.xLen(h.stream(member.parking))) === 1,
		);
		await waitFor(
			async () => (await op.inspect(member, "live", id)) === undefined,
		);
		expect(replacement.lines.filter((r) => r[0] === "invoke")).toEqual([]);
		expect((await op.inspect(member, "live", first))?.attempts).toBe(1);
	} finally {
		proxy.resume();
		await u.close();
	}
});

it("operator recovery reads the registered parking budget when a caller supplies conflicting member fields", async () => {
	const m = topics[0].subscriptions[0],
		two = [
			{
				name: "orders",
				subscriptions: [
					{
						...m,
						parkingRetry: {
							...m.parkingRetry,
							maxAttempts: 2,
							episodeTimeoutMs: 60000,
						},
					},
				],
			},
		];
	await using h = await BrokerHarness.start({ topics: two, reclaim });
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		sink = h.stream(member.parking);
	const op = new RedisParkingOperator(
		h.maint,
		h.manifest,
		h.registration,
		reclaim,
	);
	const u = await runtimeUser(h.maint, h.manifest, h.registration);
	try {
		await h.maint.sendCommand([
			"ACL",
			"SETUSER",
			u.username,
			"clearselectors",
			...h.addresses.parkingSelectors([member]),
			`(+xadd ~${stream})`,
		]);
		await using worker = await startWorker(h, u.username, u.password, two);
		const id = await append(h, stream, "first");
		await waitFor(
			async () =>
				(await op.inspect(member, "live", id))?.issue === "permission",
		);
		await worker.kill();
		const before = await op.inspect(member, "live", id);
		if (!before?.token) throw new Error("missing original token");
		await Bun.sleep(110);
		await h.maint.sendCommand([
			"ACL",
			"SETUSER",
			u.username,
			`(+xadd ~${sink})`,
		]);
		const changed = {
			...member,
			parkingRetry: {
				...member.parkingRetry,
				maxAttempts: 1,
				episodeTimeoutMs: 240000,
			},
		};
		await expect(
			op.retryAfterRecovery(changed, "live", id, before.token),
		).rejects.toMatchObject({ reason: "refused" });
		expect(await op.inspect(member, "live", id)).toEqual(before);
	} finally {
		await u.close();
	}
});

it("settles a lost successful XADD after worker death from the exact retained native frame, without a repair trial", async () => {
	const m = topics[0].subscriptions[0],
		one = [
			{
				name: "orders",
				subscriptions: [
					{
						...m,
						execution: { slots: 1 },
						parkingRetry: { ...m.parkingRetry, maxPending: 1 },
					},
				],
			},
		];
	await using h = await BrokerHarness.start({ topics: one, reclaim });
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		sink = h.stream(member.parking),
		group = h.addresses.group(member, "");
	const u = await runtimeUser(h.maint, h.manifest, h.registration);
	using proxy = await FaultProxy.start(REDIS_URL);
	try {
		await using old = await startWorker(
			h,
			u.username,
			u.password,
			one,
			proxy.url,
		);
		const lost = proxy.dropRepliesAfter("flume-park-source");
		const id = await append(h, stream, "lost-append");
		await waitForResult(lost, "server accepted native parking XADD");
		await old.kill();
		expect(await h.maint.xLen(sink)).toBe(1);
		expect(await h.maint.xPendingRange(stream, group, id, id, 1)).toHaveLength(
			1,
		);
		await h.makePendingEligible("orders", group);
		await using next = await startWorker(h, u.username, u.password, one);
		await waitFor(
			async () => (await h.maint.xPending(stream, group)).pending === 0,
		);
		expect(await h.maint.xLen(sink)).toBe(1);
		expect(next.lines.filter((row) => row[0] === "invoke")).toEqual([]);
	} finally {
		proxy.resume();
		await u.close();
	}
});

it("keeps the selected permanent source when the local publish window refuses the first parking attempt", async () => {
	await using h = await BrokerHarness.start({
		topics,
		reclaim,
		transport: { publish: { maxCount: 1 } },
	});
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.topic),
		group = h.addresses.group(m, "");
	const op = new RedisParkingOperator(
			h.maint,
			h.manifest,
			h.registration,
			reclaim,
		),
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "orders",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe,
	});
	let calls = 0;
	app.on(m, {
		async handle() {
			calls++;
			throw new PermanentFailure("declined");
		},
	});
	await app.start();
	const occupied = h.broker.publishWindow.transport(1);
	try {
		const id = await append(h, stream, "local-window");
		await waitFor(() => probe.settlementFailedCalls.length === 1);
		expect(await op.inspect(m, "live", id)).toMatchObject({
			attempts: 0,
			totalAttempts: 0,
		});
		expect(await h.maint.xLen(h.stream(m.parking))).toBe(0);
		occupied.release();
		await h.makePendingEligible("orders", group);
		await waitFor(() => probe.deadLetteredCalls.length === 1);
		expect(calls).toBe(1);
		expect((await h.maint.xPending(stream, group)).pending).toBe(0);
	} finally {
		occupied.release();
		await app.stop();
	}
});

it("parks a permanent failure from its handler's frame after an external trim removes the source entry", async () => {
	await using h = await BrokerHarness.start({ topics, reclaim });
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.topic),
		group = h.addresses.group(m, ""),
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "orders",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe,
	});
	app.on(m, {
		async handle() {
			await h.maint.sendCommand(["XTRIM", stream, "MAXLEN", "0"]);
			throw new PermanentFailure("declined");
		},
	});
	await app.start();
	try {
		await append(h, stream, "trimmed");

		await waitFor(
			() =>
				probe.deadLetteredCalls.length + probe.settlementFailedCalls.length > 0,
		);

		expect(probe.settlementFailedCalls).toEqual([]);
		const [entry] = await h.entries(m.parking);
		expect(DeadLetter.parse(entry.payload).details.source).toMatchObject({
			cause: "permanent-failure",
		});
		expect((await h.maint.xPending(stream, group)).pending).toBe(0);
	} finally {
		await app.stop();
	}
});

it("reports a confirmed original XACK when the later credit-reclamation reply is lost", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		members: [{ name: "ship", execution: { slots: 1 } }],
		transport: { settlement: { timeoutMs: 250 } },
	});
	const m = h.manifest.topics[0].subscriptions[0],
		probe = new FakeProbe(),
		stream = h.stream(m.topic),
		group = h.addresses.group(m, "");
	const app = new Flume({
		broker: h.broker,
		namespace: "orders",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe,
	});
	app.on(m, {
		async handle() {
			throw new PermanentFailure("declined");
		},
	});
	await app.start();
	try {
		const ack = proxy.stallOn("$4\r\nXACK\r\n");
		await append(h, stream, "confirmed-ack");
		await waitForResult(ack, "native original ack");
		proxy.resume();
		const cleanup = proxy.dropRepliesAfter("$4\r\nHDEL\r\n");
		await waitForResult(
			cleanup,
			"credit reclamation after source confirmation",
		);
		await waitFor(() => probe.deadLetteredCalls.length === 1);
		expect(probe.ackFailedCalls).toHaveLength(0);
		expect((await h.maint.xPending(stream, group)).pending).toBe(0);
	} finally {
		proxy.resume();
		await app.stop();
	}
});
