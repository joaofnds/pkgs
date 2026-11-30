import { describe, expect, test } from "bun:test";
import {
	ManifestSubscription,
	RetryPolicy,
	Subscription,
	TopologyManifest,
} from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import {
	RedisAddresses,
	RedisStreamsBroker,
	RedisTopologyAdmin,
} from "../src/index";
import {
	disconnectedOptions,
	fixtureManifest,
	REDIS_URL,
} from "./support/harness";
import { runtimeUser } from "./support/runtime-user";

const manifestFor = (startFrom: "beginning" | "new" = "new") =>
	fixtureManifest([
		{
			name: "orders",
			subscriptions: [{ name: "jobs", maxAttempts: 2, startFrom }],
		},
	]);
function sub(member: ManifestSubscription): Subscription {
	return new Subscription({
		...member,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
	});
}
async function withAdmin<T>(
	manifest: TopologyManifest,
	work: (
		admin: RedisTopologyAdmin,
		client: ReturnType<typeof clientFor>,
		addresses: RedisAddresses,
	) => Promise<T>,
) {
	const client = clientFor();
	await client.connect();
	try {
		return await work(
			new RedisTopologyAdmin(client, manifest, crypto.randomUUID()),
			client,
			new RedisAddresses(manifest.generation),
		);
	} finally {
		await client.close();
	}
}
function clientFor() {
	return createClient({
		url: REDIS_URL,
		RESP: 2,
		disableOfflineQueue: true,
		socket: { reconnectStrategy: false },
	});
}

test("a runtime cannot create missing Redis topology", async () => {
	const manifest = manifestFor();
	const broker = new RedisStreamsBroker({
		...disconnectedOptions(manifest),
		redis: { url: REDIS_URL },
	});
	try {
		await expect(broker.connect()).rejects.toMatchObject({
			reason: "missing-topology",
		});
	} finally {
		await broker.close();
	}
	await withAdmin(manifest, async (_admin, client, addresses) => {
		expect(
			await client.exists([
				addresses.seal,
				addresses.stream(manifest.topics[0].topic),
			]),
		).toBe(0);
	});
});

test("provisioning binds parking slots to the generation and refuses to recreate a lost reservation stripe", async () => {
	const manifest = manifestFor();
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		const state = addresses.parkingState(member.parking);
		const slot = member.parkingRetry.maxPending - 1;
		const receipt = await admin.provisionRoutes();
		expect(await client.hGet(`${state}:record:${slot}`, "revision")).toBe(
			receipt.revision,
		);
		expect(await client.get(`${state}:stripe:${slot}`)).toBe(receipt.revision);
		await client.del(`${state}:stripe:${slot}`);
		await expect(admin.verifyRoutes(receipt)).rejects.toMatchObject({
			reason: "missing-topology",
		});
		await expect(admin.provisionRoutes()).rejects.toMatchObject({
			reason: "missing-topology",
		});
		expect(await client.exists(`${state}:stripe:${slot}`)).toBe(0);
	});
});

test("captures the native start once and preserves both pending and unread on enrollment replay", async () => {
	const manifest = manifestFor();
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		const receipt = await admin.provisionRoutes();
		const stream = addresses.stream(member.topic);
		const group = addresses.group(member, "");
		await client.xAdd(stream, "100-1", { payload: "before" });
		const frontier = await admin.captureFrontier(member);
		expect(frontier).toBe("100-1");
		await client.xAdd(stream, "100-2", { payload: "before-create" });
		await admin.enroll(member, frontier);
		await client.xAdd(stream, "100-3", { payload: "unread" });
		const delivered = await client.xReadGroup(
			group,
			"observer",
			[{ key: stream, id: ">" }],
			{ COUNT: 1 },
		);
		expect(delivered?.[0].messages[0].id).toBe("100-2");
		await admin.enroll(member, frontier);
		await admin.verifyEnrollment(member, frontier);
		expect(await admin.captureFrontier(member)).toBe(frontier);
		const replica = fixtureManifest(
			[
				{
					name: "orders",
					subscriptions: [{ name: "jobs", maxAttempts: 2, startFrom: "new" }],
				},
			],
			manifest.generation,
		);
		await admin.verifyEnrollment(replica.topics[0].subscriptions[0], frontier);
		await expect(
			admin.verifyEnrollment(
				manifestFor().topics[0].subscriptions[0],
				frontier,
			),
		).rejects.toMatchObject({ reason: "refused" });
		await expect(admin.enroll(member, "100-3")).rejects.toMatchObject({
			reason: "refused",
		});
		expect(await client.xInfoGroups(stream)).toMatchObject([
			{ pending: 1, "last-delivered-id": "100-2" },
		]);
		expect((await client.xPendingRange(stream, group, "-", "+", 1))[0].id).toBe(
			"100-2",
		);
		expect(
			(
				await client.xReadGroup(group, "observer", [{ key: stream, id: ">" }], {
					COUNT: 1,
				})
			)?.[0].messages[0].id,
		).toBe("100-3");
		await expect(
			new RedisTopologyAdmin(
				client,
				manifest,
				crypto.randomUUID(),
			).provisionRoutes(),
		).rejects.toMatchObject({ reason: "refused" });
		await admin.verifyRoutes(receipt);
		await client.xGroupDestroy(stream, group);
		await expect(admin.enroll(member, frontier)).rejects.toMatchObject({
			reason: "missing-topology",
		});
		expect(await client.xInfoGroups(stream)).toHaveLength(0);
	});
});

test("refuses unreceipted same-name groups and streams", async () => {
	const manifest = manifestFor();
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		const stream = addresses.stream(member.topic);
		const group = addresses.group(member, "");
		await client.xAdd(stream, "*", { payload: "other owner" });
		await expect(admin.provisionRoutes()).rejects.toMatchObject({
			reason: "refused",
		});
		expect(await client.exists(addresses.seal)).toBe(0);
		await client.del(stream);
		await admin.provisionRoutes();
		await client.xGroupCreate(stream, group, "0");
		await expect(admin.captureFrontier(member)).rejects.toMatchObject({
			reason: "refused",
		});
		await expect(admin.enroll(member, "0-0")).rejects.toMatchObject({
			reason: "refused",
		});
		expect(await client.get(addresses.specificationKey(group))).toBeNull();
	});
});

test("a restricted Redis runtime publishes, reads and settles while its entitlement mutations are denied", async () => {
	const manifest = manifestFor("beginning");
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		const registration = await admin.provisionRoutes();
		await admin.enroll(member, await admin.captureFrontier(member));
		const name = crypto.randomUUID(),
			password = crypto.randomUUID();
		const redis = {
			url: REDIS_URL,
			username: name,
			password,
			socket: { reconnectStrategy: false as const },
		};
		const stream = addresses.stream(member.topic),
			group = addresses.group(member, "");
		await client.sendCommand([
			"ACL",
			"SETUSER",
			name,
			"reset",
			"on",
			`>${password}`,
			"~flume:*",
			"+get",
			"+type",
			"+xinfo|groups",
			"+xreadgroup",
			"+xautoclaim",
			"+xclaim",
			...addresses.parkingSelectors([member]),
			"+watch",
			"+unwatch",
			"+multi",
			"+exec",
			"+xpending",
			"+xack",
			"+xadd",
			"+ping",
			"+client|setinfo",
		]);
		const restricted = createClient({ ...redis, RESP: 2 });
		const runtime = new RedisStreamsBroker({
			manifest,
			registration,
			redis,
			readTimeout: 100,
			readCount: 1,
		});
		try {
			await restricted.connect();
			await runtime.connect();
			const received = Promise.withResolvers<Uint8Array>();
			const running = await runtime.consume(sub(member), async (msg) => {
				await msg.ack();
				received.resolve(msg.body);
			});
			await runtime.publish(member.topic, Uint8Array.of(7, 8));
			expect([...(await received.promise)]).toEqual([7, 8]);
			await running.stop();
			expect(await client.xInfoGroups(stream)).toMatchObject([
				{ name: group, pending: 0, lag: 0 },
			]);
			for (const command of [
				["XGROUP", "DESTROY", stream, group],
				["XGROUP", "CREATE", stream, "other", "0"],
				["XGROUP", "SETID", stream, group, "0"],
				["XTRIM", stream, "MAXLEN", "0"],
				["SET", addresses.seal, "changed"],
				["DEL", stream],
				["EVAL", "return 1", "0"],
			])
				await expect(restricted.sendCommand(command)).rejects.toThrow("NOPERM");
			const reattached = await runtime.prepare(sub(member), async () => {});
			await reattached.stop();
			await client.xGroupDestroy(stream, group);
			await expect(
				runtime.prepare(sub(member), async () => {}),
			).rejects.toMatchObject({ reason: "missing-topology" });
			expect(await client.xLen(stream)).toBe(1);
		} finally {
			if (restricted.isOpen) await restricted.close();
			await runtime.close();
			await client.sendCommand(["ACL", "DELUSER", name]);
		}
	});
});

test("reconciles a lost native create reply against the exact stored intent while the publisher advances", async () => {
	const manifest = manifestFor();
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		const receipt = await admin.provisionRoutes();
		const stream = addresses.stream(member.topic),
			group = addresses.group(member, "");
		await client.xAdd(stream, "50-1", { payload: "before" });
		const frontier = await admin.captureFrontier(member);
		using proxy = await FaultProxy.start(REDIS_URL);
		const interrupted = createClient({
			url: proxy.url,
			RESP: 2,
			socket: { reconnectStrategy: false },
		});
		interrupted.on("error", () => {});
		await interrupted.connect();
		const pending = new RedisTopologyAdmin(
			interrupted,
			manifest,
			receipt.authority,
		);
		try {
			const lost = proxy.dropRepliesAfter("XGROUP");
			const result = pending.enroll(member, frontier).then(
				() => false,
				() => true,
			);
			await lost;
			await waitFor(async () =>
				(await client.xInfoGroups(stream)).some((g) => g.name === group),
			);
			expect(await client.get(addresses.specificationKey(group))).toBe(
				`pending/${receipt.revision}/${frontier}`,
			);
			await client.xAdd(stream, "50-2", { payload: "during interruption" });
			proxy.sever();
			expect(await result).toBe(true);
			await admin.enroll(member, frontier);
			expect(await admin.captureFrontier(member)).toBe("50-1");
			expect(
				(
					await client.xReadGroup(group, "observer", [{ key: stream, id: ">" }])
				)?.[0].messages[0].id,
			).toBe("50-2");
		} finally {
			proxy.resume();
			if (interrupted.isOpen) interrupted.destroy();
		}
	});
});

test("proves all EXEC effects before completing a route with a partly applied native transaction", async () => {
	const manifest = manifestFor();
	await withAdmin(manifest, async (_admin, client, addresses) => {
		// Native EXEC can apply the commands on either side of a WRONGTYPE reply.
		// Force the middle DESTROY to fail on a different nonstream key.
		const wrong = `test:${crypto.randomUUID()}`;
		await client.set(wrong, "wrong-type");
		const authority = crypto.randomUUID();
		const interrupted = new RedisTopologyAdmin(
			{
				sendCommand: (args) => client.sendCommand(args),
				watch: (keys) => client.watch(keys),
				unwatch: () => client.unwatch(),
				multi() {
					const tx = client.multi();
					return {
						addCommand(args) {
							tx.addCommand(
								args[0] === "XGROUP" && args[1] === "DESTROY"
									? ["XGROUP", "DESTROY", wrong, args[3]]
									: args,
							);
						},
						exec: () => tx.exec(),
					};
				},
			},
			manifest,
			authority,
		);
		try {
			await expect(interrupted.provisionRoutes()).rejects.toThrow();
			const stream = addresses.stream(manifest.topics[0].topic);
			expect(await client.get(addresses.routeKey(stream))).toStartWith(
				"pending/",
			);
			expect((await client.xInfoGroups(stream))[0].name).toStartWith(
				"flume-provision:",
			);
			const recovery = new RedisTopologyAdmin(client, manifest, authority);
			const receipt = await recovery.provisionRoutes();
			await recovery.verifyRoutes(receipt);
			expect(await client.xLen(stream)).toBe(0);
			expect(await client.xInfoGroups(stream)).toHaveLength(0);
		} finally {
			await client.del(wrong);
		}
	});
});

test("stable broadcast stop and a matching replica retain the original pending and unread positions", async () => {
	const manifest = fixtureManifest([
		{
			name: "live",
			subscriptions: [
				{
					name: "notify",
					delivery: "broadcast",
					instanceId: "node",
					startFrom: "beginning",
					maxAttempts: 2,
					execution: { slots: 1 },
				},
			],
		},
	]);
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		const registration = await admin.provisionRoutes();
		const stream = addresses.stream(member.topic),
			group = addresses.group(member, "node");
		await client.xAdd(stream, "100-5", { payload: "held" });
		const boundary = await admin.captureFrontier(member);
		expect(boundary).toBe("100-4");
		await admin.enroll(member, boundary);
		const options = {
			manifest,
			registration,
			redis: { url: REDIS_URL },
			instanceId: "node",
			readTimeout: 50,
			readCount: 1,
		};
		const initial = await runtimeUser(
			client,
			manifest,
			registration,
			undefined,
			member,
		);
		const first = new RedisStreamsBroker({
			...options,
			redis: {
				url: REDIS_URL,
				username: initial.username,
				password: initial.password,
			},
			broadcastGrants: initial.grants,
		});
		const cleanup = new AsyncDisposableStack();
		cleanup.defer(initial.close);
		const release = Promise.withResolvers<void>(),
			held = Promise.withResolvers<void>();
		try {
			await first.connect();
			const reader = await first.consume(sub(member), async () => {
				held.resolve();
				await release.promise;
			});
			await held.promise;
			await client.xAdd(stream, "101-0", { payload: "unread" });
			await reader.stop();
			release.resolve();
			await first.close();
			await initial.close();
			const replacement = await runtimeUser(
				client,
				manifest,
				registration,
				undefined,
				member,
				initial.grants[0].issuanceId,
			);
			cleanup.defer(replacement.close);
			const second = new RedisStreamsBroker({
				...options,
				redis: {
					url: REDIS_URL,
					username: replacement.username,
					password: replacement.password,
				},
				broadcastGrants: replacement.grants,
			});
			cleanup.defer(() => second.close());
			await second.connect();
			for (const wrong of [
				new Subscription({ ...sub(member), execution: { slots: 2 } }),
				new Subscription({
					...sub(member),
					retry: new RetryPolicy({ maxAttempts: 3 }),
				}),
				new Subscription({ ...sub(member), startFrom: "new" }),
			]) {
				await expect(
					second.prepare(wrong, async () => {}),
				).rejects.toMatchObject({ reason: "manifest-mismatch" });
			}
			expect(
				() =>
					new RedisStreamsBroker({
						...options,
						reclaim: { minIdleTime: 42000 },
					}),
			).toThrow();
			expect(
				(await client.xPendingRange(stream, group, "-", "+", 1))[0].id,
			).toBe("100-5");
			await admin.verifyEnrollment(member, boundary);
			const next = Promise.withResolvers<Uint8Array>();
			await second.consume(sub(member), async (msg) => {
				await msg.ack();
				next.resolve(msg.body);
			});
			expect(Buffer.from(await next.promise).toString()).toBe("unread");
			expect(
				(await client.xPendingRange(stream, group, "-", "+", 1))[0].id,
			).toBe("100-5");
		} finally {
			release.resolve();
			await first.close();
			await cleanup.disposeAsync();
		}
	});
});

test("starts a beginning member enrolled after a trim at the oldest retained entry", async () => {
	const manifest = manifestFor("beginning");
	const member = manifest.topics[0].subscriptions[0];
	await withAdmin(manifest, async (admin, client, addresses) => {
		await admin.provisionRoutes();
		const stream = addresses.stream(member.topic);
		for (const id of ["100-1", "100-2", "100-3"])
			await client.xAdd(stream, id, { payload: id });
		await client.xTrim(stream, "MINID", "100-2");
		await admin.enroll(member, await admin.captureFrontier(member));

		const delivered = await client.xReadGroup(
			addresses.group(member, ""),
			"observer",
			[{ key: stream, id: ">" }],
			{ COUNT: 1 },
		);

		expect(delivered?.[0].messages[0].id).toBe("100-2");
	});
});

type AdminClient = ReturnType<typeof clientFor>;

async function append(client: AdminClient, stream: string, ids: string[]) {
	for (const id of ids) await client.xAdd(stream, id, { payload: id });
}

async function enrolledReadCounter(
	startFrom: "beginning" | "new",
	beforeCapture: (client: AdminClient, stream: string) => Promise<unknown>,
	beforeEnroll: (client: AdminClient, stream: string) => Promise<unknown>,
): Promise<number | null> {
	const manifest = manifestFor(startFrom);
	const member = manifest.topics[0].subscriptions[0];
	return withAdmin(manifest, async (admin, client, addresses) => {
		await admin.provisionRoutes();
		const stream = addresses.stream(member.topic);
		await beforeCapture(client, stream);
		const frontier = await admin.captureFrontier(member);
		await beforeEnroll(client, stream);
		await admin.enroll(member, frontier);
		const group = addresses.group(member, "");
		const groups = await client.xInfoGroups(stream);
		return groups.find((g) => g.name === group)?.["entries-read"] ?? null;
	});
}

test("enrollment seeds a new member's read counter with every entry a quiet stream added", async () => {
	const counter = await enrolledReadCounter(
		"new",
		(client, stream) => append(client, stream, ["100-1", "100-2", "100-3"]),
		async () => {},
	);

	expect(counter).toBe(3);
});

test("enrollment seeds a beginning member's read counter with the entries trimmed before its frontier", async () => {
	const counter = await enrolledReadCounter(
		"beginning",
		async (client, stream) => {
			await append(client, stream, ["100-1", "100-2", "100-3", "100-4"]);
			await client.xTrim(stream, "MAXLEN", 2);
		},
		async () => {},
	);

	expect(counter).toBe(2);
});

test("enrollment seeds a member's read counter with every entry a stream trimmed empty had added", async () => {
	const counter = await enrolledReadCounter(
		"beginning",
		async (client, stream) => {
			await append(client, stream, ["100-1", "100-2"]);
			await client.xTrim(stream, "MAXLEN", 0);
		},
		async () => {},
	);

	expect(counter).toBe(2);
});

test("enrollment seeds a member's read counter below the entries appended after its frontier was captured", async () => {
	const counter = await enrolledReadCounter(
		"new",
		(client, stream) => append(client, stream, ["100-1", "100-2"]),
		(client, stream) => append(client, stream, ["100-3", "100-4", "100-5"]),
	);

	expect(counter).toBe(2);
});

describe("when enrollment cannot count the entries at its frontier", () => {
	test("leaves the read counter unknown after the entries above the frontier were trimmed", async () => {
		const counter = await enrolledReadCounter(
			"new",
			(client, stream) => append(client, stream, ["100-1", "100-2"]),
			async (client, stream) => {
				await append(client, stream, ["100-3", "100-4"]);
				await client.xTrim(stream, "MAXLEN", 0);
			},
		);

		expect(counter).toBeNull();
	});

	test("leaves the read counter unknown after the entries just above the frontier were trimmed", async () => {
		const counter = await enrolledReadCounter(
			"new",
			(client, stream) => append(client, stream, ["100-1", "100-2"]),
			async (client, stream) => {
				await append(client, stream, ["100-3", "100-4"]);
				await client.xTrim(stream, "MAXLEN", 1);
			},
		);

		expect(counter).toBeNull();
	});

	test("leaves the read counter unknown after an entry above the frontier was deleted", async () => {
		const counter = await enrolledReadCounter(
			"new",
			(client, stream) => append(client, stream, ["100-1", "100-2"]),
			async (client, stream) => {
				await append(client, stream, ["100-3", "100-4"]);
				await client.xDel(stream, "100-4");
			},
		);

		expect(counter).toBeNull();
	});

	test("leaves the read counter unknown when more entries follow the frontier than it scans", async () => {
		const counter = await enrolledReadCounter(
			"new",
			(client, stream) => append(client, stream, ["100-1"]),
			(client, stream) =>
				append(
					client,
					stream,
					Array.from({ length: 257 }, (_, index) => `101-${index + 1}`),
				),
		);

		expect(counter).toBeNull();
	});
});
