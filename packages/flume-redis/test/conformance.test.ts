import { afterAll, expect, it, setDefaultTimeout } from "bun:test";
import { DeliveryAdmission, Topic, TopologyManifest } from "@joaofnds/flume";
import {
	brokerContractTests,
	expectTerminalProducer,
	redriveParkingPage,
	uniqueTopic,
} from "@joaofnds/flume-tck";
import { createClient, RESP_TYPES } from "redis";
import {
	RedisAddresses,
	RedisStreamsBroker,
	RedisTopologyAdmin,
	RedisTopologyReceipt,
} from "../src/index";
import { runtimeUser } from "./support/runtime-user";

setDefaultTimeout(140_000);

import { BrokerHarness, REDIS_URL } from "./support/harness";

const TEST_RECLAIM = {
	interval: 250,
	minIdleTime: 16_000,
	throughputThreshold: 1_000_000,
};

const authorities = new WeakMap<TopologyManifest, string>();
const receipts = new WeakMap<TopologyManifest, RedisTopologyReceipt>();
const users = new Set<string>();
afterAll(async () => {
	if (!users.size) return;
	const client = connectAdmin();
	await client.connect();
	try {
		await client.sendCommand(["ACL", "DELUSER", ...users]);
	} finally {
		await client.close();
		users.clear();
	}
});
async function withAdmin<T>(
	manifest: TopologyManifest,
	work: (
		admin: RedisTopologyAdmin,
		client: ReturnType<typeof connectAdmin>,
	) => Promise<T>,
): Promise<T> {
	const client = connectAdmin();
	await client.connect();
	const authority = authorities.get(manifest) ?? crypto.randomUUID();
	authorities.set(manifest, authority);
	try {
		return await work(
			new RedisTopologyAdmin(client, manifest, authority, TEST_RECLAIM),
			client,
		);
	} finally {
		await client.close();
	}
}
function connectAdmin() {
	return createClient({
		url: REDIS_URL,
		RESP: 2,
		disableOfflineQueue: true,
	}).withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
}

brokerContractTests<RedisStreamsBroker>("RedisStreamsBroker", {
	capabilities: {
		redelivery: true,
		startFromBeginning: true,
		broadcast: true,
		redrive: true,
	},
	async makeBroker(options) {
		const registration = receipts.get(options.manifest);
		if (!registration) throw new Error("Missing trusted fixture receipt");
		const member =
			options.broadcastMember ??
			(options.instanceId === undefined
				? undefined
				: options.manifest.topics
						.flatMap((part) => part.subscriptions)
						.find((m) => m.instanceId === options.instanceId));
		const { username, password, grants } = await withAdmin(
			options.manifest,
			async (_admin, client) =>
				runtimeUser(
					client,
					options.manifest,
					registration,
					TEST_RECLAIM,
					member,
				),
		);
		users.add(username);
		const restricted = createClient({ url: REDIS_URL, username, password });
		await restricted.connect();
		try {
			const addresses = new RedisAddresses(options.manifest.generation),
				stream = addresses.stream(options.manifest.topics[0].topic);
			for (const command of [
				["XGROUP", "CREATE", stream, "unauthorized", "0-0"],
				["XGROUP", "DESTROY", stream, "unauthorized"],
				["XTRIM", stream, "MAXLEN", "0"],
				["SET", addresses.seal, "wrong"],
			])
				await expect(restricted.sendCommand(command)).rejects.toThrow("NOPERM");
		} finally {
			await restricted.close();
		}
		const broker = new RedisStreamsBroker({
			admission: new DeliveryAdmission(),
			transport: { settlement: { timeoutMs: 250 } },
			broadcastGrants: grants,
			registration,
			redis: { url: REDIS_URL, username, password },
			manifest: options.manifest,
			readTimeout: 100,
			readCount: 1,
			reclaim: TEST_RECLAIM,
			healthCheckInterval: 25,
			consumerName: options.consumerName,
			instanceId: options.instanceId,
		});
		await broker.connect();
		return broker;
	},
	closeBroker: (broker) => broker.close(),
	provisionTopology: (manifest) =>
		withAdmin(manifest, async (admin) => {
			receipts.set(manifest, await admin.provisionRoutes());
		}),
	provisionSubscription: (manifest, member) =>
		withAdmin(manifest, async (admin) =>
			admin.enroll(member, await admin.captureFrontier(member)),
		),
	readParking: (manifest, topic) =>
		withAdmin(manifest, async (_admin, client) => {
			const entries = await client.xRange(
				new RedisAddresses(manifest.generation).stream(topic),
				"-",
				"+",
			);
			return (entries ?? []).map((entry) => entry.message.payload);
		}),
	async redrive(manifest, parking) {
		const registration = receipts.get(manifest);
		if (!registration) throw new Error("missing topology receipt");
		return withAdmin(manifest, async (_admin, client) => {
			const user = await runtimeUser(
				client,
				manifest,
				registration,
				TEST_RECLAIM,
			);
			try {
				const replay = new RedisAddresses(manifest.generation).replay(parking);
				await client.sendCommand([
					"ACL",
					"SETUSER",
					user.username,
					"clearselectors",
					`(+xadd ~${replay})`,
				]);
				const writer = new RedisStreamsBroker({
					manifest,
					registration,
					redis: {
						url: REDIS_URL,
						username: user.username,
						password: user.password,
					},
					reclaim: TEST_RECLAIM,
				});
				try {
					await writer.connect();
					return await redriveParkingPage(writer.parkingTransport(), parking);
				} finally {
					await writer.close();
				}
			} finally {
				await user.close();
			}
		});
	},
	deliveryTimeoutMs: 120000,
	quietWindowMs: TEST_RECLAIM.minIdleTime + 4 * TEST_RECLAIM.interval + 1000,
});

it("refuses a new producer-only facade after its native connection ends", async () => {
	const name = uniqueTopic();
	const topic = new Topic("orders");
	await using harness = await BrokerHarness.start({
		redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } },
	});
	await harness.broker.publish(topic, Uint8Array.of(1));

	expect(await harness.killNamedClients(name)).toBe(1);

	await expectTerminalProducer(harness.broker, topic.name);
});
