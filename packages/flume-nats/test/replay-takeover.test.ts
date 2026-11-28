import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeadLetter, Envelope, EventId } from "@joaofnds/flume";
import { ParkingOperator, ReplayIntentStore } from "@joaofnds/flume/operator";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { natsReplayAddress, replayHeader } from "../src/nats-address";
import { NatsParkingTransport } from "../src/operator";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import {
	type RelayFixture,
	replayLogin,
	replayMembers,
} from "./support/replay-fixture";

it("takes over a killed relay after native source expiry and confirms scoped duplicates inside and outside the native window", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("tck-admin", {
		generation,
		idleHeartbeat: 500,
	});
	const topic = uniqueTopic();
	const [target, sibling] = replayMembers(topic);
	const topology = await harness.provision({
		subscriptions: [target, sibling],
	});
	const member = topology.manifest.requireSubscription(target);
	const other = topology.manifest.requireSubscription(sibling);
	const replay = natsReplayAddress(member, generation);
	const parking = topology.streamReceipt(member.parking).stream;
	const broker = await harness.startBroker({
		user: "tck-runtime",
		pass: "test",
		inboxPrefix: "_INBOX.tck",
	});
	const bytes = new Envelope({
		id: new EventId({ producer: "checkout", value: "retry" }),
		dispatchedAt: new Date(0),
		payload: Uint8Array.of(0, 255, 42),
	}).toBytes();
	const eventId = Envelope.parse(bytes).id.key();
	const parked = new DeadLetter({
		body: bytes,
		details: {
			source: { cause: "permanent-failure", eventId },
			destination: member.parking.key(),
			deliveryCount: 1,
			parkedAt: new Date(),
			handlerInvoked: true,
		},
	}).toBytes();
	await broker.publish(member.parking, parked);
	const windowMs = 4000;
	const configured = await harness.jsm.streams.update(replay.stream.name, {
		duplicate_window: windowMs * 1e6,
	});
	expect(configured.config.duplicate_window).toBe(windowMs * 1e6);
	await using native = await NatsParkingTransport.connect(topology, {
		...replayLogin,
		servers: NATS_URL,
	});
	const directory = await mkdtemp(join(tmpdir(), "flume-nats-replay-"));
	try {
		const store = ReplayIntentStore.open(directory, {
			maxAttempts: 3,
			attemptDeadlineMs: 3000,
			retryDelay: { initialMs: 10, maximumMs: 10 },
		});
		const operator = new ParkingOperator(native, store);
		const [entry] = (await operator.list(member.parking)).entries;
		if (entry?.status !== "ready")
			throw new Error("expected a replayable parking entry");
		const request = operator.newRequestId();
		const intent = await operator.accept(member.parking, entry.event, request);
		const original = (await harness.jsm.streams.info(parking)).config;
		await harness.jsm.streams.update(parking, {
			max_age: 100_000_000,
			duplicate_window: 100_000_000,
		});
		await waitFor(
			async () =>
				(await harness.jsm.streams.info(parking)).state.messages === 0,
		);
		await harness.jsm.streams.update(parking, {
			max_age: original.max_age,
			duplicate_window: original.duplicate_window,
		});
		expect(
			await native.read(member.parking, entry.event.position),
		).toBeUndefined();
		expect(await operator.accept(member.parking, entry.event, request)).toEqual(
			intent,
		);
		await expect(
			operator.accept(member.parking, entry.event, operator.newRequestId()),
		).rejects.toThrow("parking position");
		const registration = {
			authority: topology.authority,
			streams: [
				topology.streamReceipt(target.topic),
				...[member, other].flatMap((m) => [
					topology.streamReceipt(m.parking),
					topology.streamReceipt(m.parking, "control"),
					topology.streamReceipt(m.parking, "replay"),
				]),
			],
			consumers: [member, other].flatMap((m) => [
				topology.consumerReceipt(m),
				topology.consumerReceipt(m, "replay"),
			]),
		};
		const recorded = async (seq: number) => {
			const msg = await harness.jsm.streams.getMessage(replay.stream.name, {
				seq,
			});
			if (!msg) throw new Error("missing confirmed native replay position");
			expect(msg.subject).toBe(replay.subject);
			expect(msg.seq).toBe(seq);
			expect(msg.header?.values(replayHeader)).toEqual([intent.id]);
			expect(msg.header?.has("Nats-Msg-Id")).toBe(false);
			expect(msg.data).toEqual(bytes);
			return msg.time.getTime();
		};
		const ambiguous = async (sequence: number) => {
			const proxy = await harness.proxy();
			let lost = false;
			void proxy.dropRepliesAfter(`HPUB ${replay.subject} `).then(() => {
				lost = true;
			});
			const config: RelayFixture = {
				generation,
				topic,
				registration,
				directory,
				intentId: intent.id,
				url: proxy.url,
			};
			const child = Bun.spawn(
				[
					process.execPath,
					join(__dirname, "support/replay-process.ts"),
					JSON.stringify(config),
				],
				{ stdout: "ignore", stderr: "pipe" },
			);
			try {
				await waitFor(
					async () => {
						if (child.exitCode !== null)
							throw new Error(
								`relay exited ${child.exitCode}: ${await new Response(child.stderr).text()}`,
							);
						return lost;
					},
					{
						message:
							"relay did not reach native publication while holding its process lock",
					},
				);
				await waitFor(
					async () =>
						(await harness.jsm.streams.info(replay.stream.name)).state
							.messages === sequence,
				);
				expect(store.get(intent.id)).toMatchObject({
					state: "pending",
					attempts: sequence,
					possiblePublication: true,
					lastOutcome: "unknown",
				});
				expect(await operator.relay(member.parking, intent.id)).toBe(0);
				return await recorded(sequence);
			} finally {
				child.kill("SIGKILL");
				await child.exited;
				proxy.close();
			}
		};
		const first = await ambiguous(1);
		const second = await ambiguous(2);
		expect(second - first).toBeLessThan(windowMs);
		await waitFor(
			async () =>
				Date.parse(
					(await harness.jsm.streams.info(replay.stream.name)).ts ?? "",
				) >
				second + windowMs,
			{ timeout: windowMs + 5000 },
		);
		expect(await operator.relay(member.parking, intent.id)).toBe(1);
		const third = await recorded(3);
		expect(third - second).toBeGreaterThanOrEqual(windowMs);
		console.log(
			"JetStream replay positions",
			JSON.stringify({
				windowMs,
				withinWindowMs: second - first,
				afterWindowMs: third - second,
			}),
		);
		expect(store.get(intent.id)).toMatchObject({
			id: intent.id,
			requestId: request,
			state: "confirmed",
			attempts: 3,
			possiblePublication: true,
			lastOutcome: "confirmed",
		});
		expect(await operator.relay(member.parking, intent.id)).toBe(0);
		const targetRoutes: string[] = [],
			siblingRoutes: string[] = [];
		await broker.consume(target, async (msg) => {
			if (msg.provenance?.route === "replay") {
				expect(msg.replayId).toBe(intent.id);
				expect(msg.body).toEqual(bytes);
			}
			await msg.ack();
			targetRoutes.push(`${msg.provenance?.route ?? "live"}/${msg.id}`);
		});
		await broker.consume(sibling, async (msg) => {
			await msg.ack();
			siblingRoutes.push(`${msg.provenance?.route ?? "live"}/${msg.id}`);
		});
		await waitFor(() => targetRoutes.length === 3);
		await broker.publish(target.topic, Uint8Array.of(9));
		await waitFor(
			() => targetRoutes.length === 4 && siblingRoutes.length === 1,
		);
		expect(targetRoutes).toEqual([
			"replay/1",
			"replay/2",
			"replay/3",
			"live/1",
		]);
		expect(siblingRoutes).toEqual(["live/1"]);
		expect(
			(await topology.inspectConsumer(harness.jsm, member, "replay")).ack_floor
				.stream_seq,
		).toBe(3);
		expect(
			(await topology.inspectConsumer(harness.jsm, other, "replay")).delivered
				.stream_seq,
		).toBe(0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 20000);
