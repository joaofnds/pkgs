import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	GapCount,
	GapTotals,
	ParkedExpiry,
	SubscriptionAddress,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { createConnection, RedisConnection } from "../../src/redis-connection";
import { parkingStreamKey, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { RedisTransactions } from "../../src/redis-transactions";
import { brokerUrl } from "../broker-url";

const random = new SystemRandom();
const GROUP = "billing:charge";
const NOTHING: GapTotals = {
	neverDelivered: exact(0),
	removedWhilePending: exact(0),
	unknown: 0,
};

interface NodeSize {
	readonly "stream-node-max-entries": string;
	readonly "stream-node-max-bytes": string;
}

const ONE_NODE: NodeSize = {
	"stream-node-max-entries": "0",
	"stream-node-max-bytes": "0",
};
const DEFAULT_NODES: NodeSize = {
	"stream-node-max-entries": "100",
	"stream-node-max-bytes": "4096",
};

function exact(count: number): GapCount {
	return { count, bound: "exact" };
}

describe(RedisRetentionSweep, () => {
	let control: RedisConnection;
	let transaction: RedisConnection;
	let retention: RedisRetentionSweep;

	beforeAll(async () => {
		control = createConnection({
			url: brokerUrl(),
			name: "node-size-sweep-test",
			random,
		});
		transaction = createConnection({
			url: brokerUrl(),
			name: "node-size-sweep-test-transaction",
			random,
		});
		await Promise.all([control.connect(), transaction.connect()]);
		retention = new RedisRetentionSweep(
			control,
			new RedisTransactions(transaction),
			"sweep-node-size",
		);
	});

	afterAll(() => Promise.all([control.destroy(), transaction.destroy()]));

	/** Stores entries at the milliseconds 1 to `count` of `stream` under the node size given. */
	async function storedIn(
		nodeSize: NodeSize,
		stream: string,
		count: number,
	): Promise<void> {
		const previous = await control.configGet(Object.keys(nodeSize));
		await control.configSet({ ...nodeSize });
		try {
			const adds = control.multi();
			for (let ms = 1; ms <= count; ms += 1)
				adds.xAdd(stream, `${ms}-0`, { envelope: `${ms}` });
			await adds.exec();
		} finally {
			await control.configSet(previous);
		}
	}

	/** Stores `count` entries under the node size given, and leaves each one pending in the group. */
	async function pendingIn(nodeSize: NodeSize, count: number): Promise<Topic> {
		const topic = new Topic(`orders.${random.id()}`);
		const stream = topicStreamKey(topic);
		await storedIn(nodeSize, stream, count);

		await control.xGroupCreate(stream, GROUP, "0");
		await control.xReadGroup(
			GROUP,
			"competing",
			{ key: stream, id: ">" },
			{ COUNT: count },
		);
		return topic;
	}

	async function sweptPast(topic: Topic, count: number): Promise<GapTotals> {
		await retention.sweep({
			topic,
			strategy: "window",
			cutoffMs: count + 1,
			periodMs: 60_000,
			signal: new AbortController().signal,
			counted: () => {},
			parkings: [],
			expired: () => {},
		});

		const gaps = await retention.gaps(topic);
		return (
			gaps.find(({ subscription }) => subscription.name === "charge")?.totals ??
			NOTHING
		);
	}

	it("counts each pending entry a chunk removed when one reply lists them all", async () => {
		const topic = await pendingIn(ONE_NODE, 10_000);

		const totals = await sweptPast(topic, 10_000);

		expect(totals).toEqual({ ...NOTHING, removedWhilePending: exact(10_000) });
	});

	it("counts exactly when the reply lists pending entries past what the chunk removed", async () => {
		const topic = await pendingIn(DEFAULT_NODES, 10_050);

		const totals = await sweptPast(topic, 10_050);

		expect(totals).toEqual({ ...NOTHING, removedWhilePending: exact(10_050) });
	});

	describe("when a chunk removes more pending entries than one reply lists", () => {
		it("counts a gap of unknown size beside what the reply listed", async () => {
			const topic = await pendingIn(ONE_NODE, 10_002);

			const totals = await sweptPast(topic, 10_002);

			expect(totals).toEqual({
				...NOTHING,
				removedWhilePending: exact(10_001),
				unknown: 1,
			});
		});
	});

	it("expires and counts every parked entry past its age when one node holds the parking", async () => {
		const subscription = new SubscriptionAddress({
			topic: new Topic(`orders.${random.id()}`),
			namespace: "billing",
			name: "charge",
		});
		await storedIn(ONE_NODE, parkingStreamKey(subscription), 10_050);
		const expired: ParkedExpiry[] = [];

		await retention.sweep({
			topic: subscription.topic,
			strategy: "window",
			cutoffMs: 1,
			periodMs: 60_000,
			signal: new AbortController().signal,
			counted: () => {},
			parkings: [{ subscription, cutoffMs: 10_051 }],
			expired: (expiry) => expired.push(expiry),
		});

		expect({
			expired,
			left: await control.xLen(parkingStreamKey(subscription)),
		}).toEqual({
			expired: [{ subscription, count: 10_050, bound: "exact" }],
			left: 0,
		});
	});
});
