import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { ClientClosedError } from "redis";

import { topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { beforeFirst } from "../support/before-first";
import { chargeOf } from "../support/charge-of";
import { deletingBefore } from "../support/deleting-before";
import { SweepHarness } from "../support/sweep-harness";
import { uniqueTopic } from "../support/unique-topic";

const ANOTHER_INSTANCE_ID = "00000000000000bb";

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	describe("backlog", () => {
		it("reads what each competing subscription has yet to receive as its lag, and what its parking holds", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 2,
				acknowledged: 1,
			});
			await harness.topics.park(chargeOf(topic), [1_000, 2_000]);

			const backlog = await harness.retention.backlog(topic);

			expect(backlog).toEqual([
				{ subscription: chargeOf(topic), lag: 3, parked: 2 },
			]);
		});

		it("reads no backlog for a topic with no stream", async () => {
			expect(await harness.retention.backlog(uniqueTopic())).toEqual([]);
		});

		it("leaves out the group of each broadcast instance", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribeInstance(topic, ANOTHER_INSTANCE_ID);

			const backlog = await harness.retention.backlog(topic);

			expect(backlog).toEqual([]);
		});

		it("shows no lag for a subscription whose lag the server cannot count", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 1,
				acknowledged: 0,
			});
			await harness.server.client.xDel(topicStreamKey(topic), ids[3]);

			const backlog = await harness.retention.backlog(topic);

			expect(backlog).toEqual([{ subscription: chargeOf(topic), parked: 0 }]);
		});
	});

	describe("when an instance destroys its broadcast group while another observes the topic", () => {
		it("observes the positions whose groups remain", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			const stream = topicStreamKey(topic);
			const stopping = await harness.topics.subscribeInstance(
				topic,
				"00000000000000aa",
			);
			await harness.topics.subscribeInstance(topic, ANOTHER_INSTANCE_ID);
			const observing = harness.sweepOver({
				control: beforeFirst(harness.control, "xInfoConsumers", () =>
					harness.server.client.xGroupDestroy(stream, stopping),
				),
			});

			const observed = await observing.observePositions(topic);

			expect(observed.positions.map(({ instanceId }) => instanceId)).toEqual([
				ANOTHER_INSTANCE_ID,
			]);
		});
	});

	describe("when a retire deletes the topic stream while it observes the topic", () => {
		it("observes no position", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			const stream = topicStreamKey(topic);
			await harness.topics.subscribeInstance(topic, ANOTHER_INSTANCE_ID);
			const observing = harness.sweepOver({
				control: deletingBefore(harness.control, "xInfoConsumers", stream),
			});

			const observed = await observing.observePositions(topic);

			expect(observed.positions).toEqual([]);
		});
	});

	describe("when its connection is lost", () => {
		let observing: RedisRetentionSweep;

		beforeEach(() => {
			observing = harness.sweepOver({ control: harness.proxied });
		});

		afterEach(() => harness.restoreProxied());

		it("names a different connection in an observation once it is back", async () => {
			const topic = uniqueTopic();
			const before = await observing.observePositions(topic);
			await harness.dropProxied();
			await harness.restoreProxied();

			const after = await observing.observePositions(topic);

			expect(after.connection).not.toBe(before.connection);
		});

		it("refuses an observation until it is back, so none reads across a reconnect", async () => {
			const topic = uniqueTopic();
			await harness.dropProxied();

			const refusal = await rejectionOf(observing.observePositions(topic));

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "unavailable",
					cause: expect.any(ClientClosedError),
				}),
			);
		});
	});
});
