import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import {
	SystemClock,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { FakeClock } from "@joaofnds/flume/testing";

import {
	parkingStreamKey,
	sweepLockKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { beforeFirst } from "../support/before-first";
import { chargeOf } from "../support/charge-of";
import { denialsLogged } from "../support/denials-logged";
import { errorReply } from "../support/error-reply";
import { readsIntentsOnly } from "../support/reads-intents-only";
import { SweepHarness } from "../support/sweep-harness";
import { CUTOFF_MS } from "../support/sweep-runs";
import { sweepingUser } from "../support/sweeping-user";
import { trimOnly } from "../support/trim-only";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const ANOTHER_INSTANCE_ID = "00000000000000bb";
const FIVE_MINUTES_MS = 5 * 60_000;

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	describe("when its connection is down", () => {
		const topic = uniqueTopic();
		const subscription = chargeOf(topic);
		const position = { subscription, instanceId: ANOTHER_INSTANCE_ID };
		let cutOff: RedisRetentionSweep;

		beforeAll(async () => {
			cutOff = harness.sweepOver({
				control: harness.proxied,
				transaction: harness.proxied,
			});
			await harness.dropProxied();
		});

		afterAll(() => harness.restoreProxied());

		it.each([
			{
				call: "a sweep",
				run: () => harness.sweeps.run(topic, { by: cutOff }),
				refusal: { constructor: SweepRefusedError, reason: "unavailable" },
			},
			{
				call: "the removal of a dead broadcast position",
				run: () => cutOff.deleteInstancePosition(position),
				refusal: { constructor: SweepRefusedError, reason: "unavailable" },
			},
			{
				call: "a read of the gaps",
				run: () => cutOff.gaps(topic),
				refusal: {
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				},
			},
			{
				call: "a read of the backlog",
				run: () => cutOff.backlog(topic),
				refusal: {
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				},
			},
			{
				call: "the record of a loss",
				run: () => cutOff.recordLoss(subscription, "messages"),
				refusal: {
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
				},
			},
		])("refuses $call as $refusal.reason", async ({ run, refusal }) => {
			expect(await rejectionOf(run())).toEqual(
				expect.objectContaining(refusal),
			);
		});
	});

	describe("when its user may not trim the topic", () => {
		it("refuses the sweep for permission, keeping the server's error, and removes and counts nothing", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await using user = await sweepingUser(
				harness.server,
				["~*", "&*", "+@all", "-xtrim"],
				systemClock,
			);

			const refusal = await rejectionOf(
				harness.sweeps.run(topic, { by: user.sweep }),
			);

			expect({
				refusal,
				remaining: await harness.topics.ids(topic),
				gaps: await harness.retention.gaps(topic),
				intents: await harness.intents.count(topic),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
					cause: errorReply("NOPERM"),
				}),
				remaining: ids,
				gaps: [],
				intents: 0,
			});
		});

		it("leaves the topic's sweep lock to another instance", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await using user = await sweepingUser(
				harness.server,
				["~*", "&*", "+@all", "-xtrim"],
				systemClock,
			);

			await rejectionOf(harness.sweeps.run(topic, { by: user.sweep }));

			expect(await harness.server.client.exists(sweepLockKey(topic))).toBe(0);
		});

		it("names the lock it may not release either among the refused steps", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await using user = await sweepingUser(
				harness.server,
				["~*", "&*", "+@all", "-xtrim", "-del"],
				systemClock,
			);

			const refusal = await rejectionOf(
				harness.sweeps.run(topic, { by: user.sweep }),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: SweepRefusedError,
					steps: [
						expect.stringContaining(topicStreamKey(topic)),
						expect.stringContaining(sweepLockKey(topic)),
					],
				}),
			);
		});

		it("expires the parked messages of a parking it may trim all the same", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.park(chargeOf(topic));
			await using user = await sweepingUser(
				harness.server,
				trimOnly(parkingStreamKey(chargeOf(topic))),
				systemClock,
			);

			const refusal = await rejectionOf(
				harness.sweeps.run(topic, {
					by: user.sweep,
					parkings: [
						{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
					],
				}),
			);

			expect({
				refusal,
				remaining: await harness.topics.ids(topic),
				parked: await harness.sweeps.maybeExpiredOf(chargeOf(topic)),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: ids,
				parked: { expired: 3, unknown: 0 },
			});
		});

		it("skips the refused trim on its later sweeps and reports no refusal again", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await using user = await sweepingUser(
				harness.server,
				trimOnly(parkingStreamKey(chargeOf(topic))),
				systemClock,
			);
			await rejectionOf(harness.sweeps.run(topic, { by: user.sweep }));

			await harness.sweeps.run(topic, { by: user.sweep });

			expect(
				await denialsLogged(harness.server.client, {
					user: user.name,
					keyOrCommand: topicStreamKey(topic),
				}),
			).toBe(1);
		});

		it("leaves the topic's sweep lock to another instance on its later sweeps", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await using user = await sweepingUser(
				harness.server,
				trimOnly(parkingStreamKey(chargeOf(topic))),
				systemClock,
			);
			await rejectionOf(harness.sweeps.run(topic, { by: user.sweep }));

			await harness.sweeps.run(topic, { by: user.sweep });

			expect(await harness.server.client.exists(sweepLockKey(topic))).toBe(0);
		});
	});

	describe("when its user is given the right to trim the topic", () => {
		it("trims the topic once five minutes have passed since the refusal", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			const clock = new FakeClock();
			await using user = await sweepingUser(
				harness.server,
				trimOnly(parkingStreamKey(chargeOf(topic))),
				clock,
			);
			await rejectionOf(harness.sweeps.run(topic, { by: user.sweep }));
			await user.grant(["+xtrim"]);
			clock.advance(FIVE_MINUTES_MS);

			await harness.sweeps.run(topic, { by: user.sweep });

			expect(await harness.topics.ids(topic)).toEqual(ids.slice(3));
		});
	});

	describe("when its user may trim the topic but record no intent", () => {
		it("removes what every subscription acknowledged on its later sweeps", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 2,
			});
			await using user = await sweepingUser(
				harness.server,
				readsIntentsOnly(topic),
				systemClock,
			);
			await rejectionOf(
				harness.sweeps.run(topic, {
					strategy: "untilAcknowledged",
					by: user.sweep,
				}),
			);
			await harness.server.groupOf(chargeOf(topic)).acknowledge(...ids);

			await harness.sweeps.run(topic, {
				strategy: "untilAcknowledged",
				by: user.sweep,
			});

			expect(await harness.topics.ids(topic)).toEqual([]);
		});
	});

	describe("when its user may not trim a parking", () => {
		it("trims the topic all the same", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			const parkedIds = await harness.topics.park(chargeOf(topic));
			await using user = await sweepingUser(
				harness.server,
				trimOnly(topicStreamKey(topic)),
				systemClock,
			);

			const refusal = await rejectionOf(
				harness.sweeps.run(topic, {
					by: user.sweep,
					parkings: [
						{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
					],
				}),
			);

			expect({
				refusal,
				remaining: await harness.topics.ids(topic),
				parked: await harness.topics.parkedIds(chargeOf(topic)),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: ids.slice(3),
				parked: parkedIds,
			});
		});
	});

	describe("when its user may not read the consumers of a broadcast group", () => {
		const DENIED = ["~*", "&*", "+@all", "-xinfo|consumers"];

		it("refuses the observation for permission once, then observes nothing", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribeInstance(topic, ANOTHER_INSTANCE_ID);
			await using user = await sweepingUser(
				harness.server,
				DENIED,
				systemClock,
			);

			const refusal = await rejectionOf(user.sweep.observePositions(topic));
			const later = await user.sweep.observePositions(topic);

			expect({ refusal, later: later.positions }).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				later: [],
			});
		});

		it("still takes the topic's sweep lock", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribeInstance(topic, ANOTHER_INSTANCE_ID);
			await using user = await sweepingUser(
				harness.server,
				DENIED,
				systemClock,
			);
			await rejectionOf(user.sweep.observePositions(topic));

			await harness.sweeps.run(topic, { by: user.sweep });

			expect(await harness.server.client.exists(sweepLockKey(topic))).toBe(1);
		});
	});

	describe("when its user may not destroy a broadcast group", () => {
		it("refuses the delete for permission once, then leaves the group alone", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			const group = await harness.topics.subscribeInstance(
				topic,
				ANOTHER_INSTANCE_ID,
			);
			await using user = await sweepingUser(
				harness.server,
				["~*", "&*", "+@all", "-xgroup|destroy"],
				systemClock,
			);
			const position = {
				subscription: chargeOf(topic),
				instanceId: ANOTHER_INSTANCE_ID,
			};

			const refusal = await rejectionOf(
				user.sweep.deleteInstancePosition(position),
			);
			await user.grant(["+xgroup|destroy"]);
			await user.sweep.deleteInstancePosition(position);

			expect({
				refusal,
				groups: await harness.topics.groupNames(topic),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				groups: [group],
			});
		});
	});

	describe("when the server fails the sweep for another reason", () => {
		it("rejects with the server's error as it is", async () => {
			const topic = uniqueTopic();
			await harness.server.client.set(topicStreamKey(topic), "not a stream");

			expect(await rejectionOf(harness.sweeps.run(topic))).toEqual(
				errorReply("WRONGTYPE"),
			);
		});

		it("leaves the topic's sweep lock to another instance", async () => {
			const topic = uniqueTopic();
			await harness.server.client.set(topicStreamKey(topic), "not a stream");

			await rejectionOf(harness.sweeps.run(topic));

			expect(await harness.server.client.exists(sweepLockKey(topic))).toBe(0);
		});

		it("keeps the lock another instance took once its own expired", async () => {
			const topic = uniqueTopic();
			await harness.server.client.set(topicStreamKey(topic), "not a stream");
			const sweep = harness.sweepOver({
				control: beforeFirst(harness.control, "sMembers", () =>
					harness.server.client.set(sweepLockKey(topic), "another"),
				),
			});

			await rejectionOf(harness.sweeps.run(topic, { by: sweep }));

			expect(await harness.server.client.get(sweepLockKey(topic))).toBe(
				"another",
			);
		});
	});
});
