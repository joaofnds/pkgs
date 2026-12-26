import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { SweepRefusedError } from "@joaofnds/flume/adapter";

import { AcknowledgedTrim } from "../src/acknowledged-trim";
import { RedisConnection } from "../src/redis-connection";
import { acknowledgedTrimKey, topicStreamKey } from "../src/redis-keys";
import { CHUNK_ENTRIES } from "../src/sweep-chunk";
import { afterGroupsRead } from "./support/after-groups-read";
import { billingSubscription } from "./support/billing-subscription";
import { chargeOf } from "./support/charge-of";
import { claimAndRunReplied } from "./support/claim-and-run-replied";
import { connectionWithout } from "./support/connection-without";
import { errorReply } from "./support/error-reply";
import { heldAtGroupsRead } from "./support/held-at-groups-read";
import { InspectedServer } from "./support/inspected-server";
import { OpenedConnections } from "./support/opened-connections";
import { OpenedTrims } from "./support/opened-trims";
import { DEFAULT_NODES, storeInNodes } from "./support/store-in-nodes";
import { uniqueTopic } from "./support/unique-topic";

const FIVE_MINUTES_MS = 5 * 60_000;

const systemClock = new SystemClock();

describe(AcknowledgedTrim, () => {
	const connections = new OpenedConnections();
	const trims = new OpenedTrims();
	let server: InspectedServer;
	let control: RedisConnection;

	beforeAll(async () => {
		server = await InspectedServer.connect();
		control = await connections.open("acktrim-test");
	});

	afterEach(() => trims.stop());

	afterAll(async () => {
		server.disconnect();
		await connections.close();
	});

	it("removes what every group acknowledged, up to the first entry one still has pending", async () => {
		const topic = uniqueTopic();
		const stream = topicStreamKey(topic);
		const ids = await server.streams.append(stream, 3);
		const charge = server.groupOf(chargeOf(topic));
		await charge.create();
		const [first, second] = await charge.read(3);
		await charge.acknowledge(first, second);

		await trims.run({ control, topic, stream });

		expect(await server.streams.ids(stream)).toEqual([ids[2]]);
	});

	it("keeps what one group has yet to read", async () => {
		const topic = uniqueTopic();
		const stream = topicStreamKey(topic);
		const ids = await server.streams.append(stream, 3);
		const charge = server.groupOf(chargeOf(topic));
		const audit = server.groupOf(billingSubscription(topic, "audit"));
		await charge.create();
		const delivered = await charge.read(3);
		await charge.acknowledge(...delivered);
		await audit.create();
		await audit.read(1);

		await trims.run({ control, topic, stream });

		expect(await server.streams.ids(stream)).toEqual(ids);
	});

	it("leaves a stream no group reads as it is", async () => {
		const topic = uniqueTopic();
		const stream = topicStreamKey(topic);
		const ids = await server.streams.append(stream, 3);

		await trims.run({ control, topic, stream });

		expect(await server.streams.ids(stream)).toEqual(ids);
	});

	it("holds the stream's trim key for a second", async () => {
		const topic = uniqueTopic();
		const stream = topicStreamKey(topic);
		await server.streams.append(stream, 1);
		const key = acknowledgedTrimKey(topic, stream);

		const startedAtMs = systemClock.monotonicNow();
		await trims.run({ control, topic, stream });
		const leftMs = await control.pTTL(key);
		const elapsedMs = systemClock.monotonicNow() - startedAtMs;

		expect(leftMs).toBeLessThanOrEqual(1_000);
		expect(leftMs + elapsedMs).toBeGreaterThanOrEqual(999);
	});

	it("skips its run while another instance holds the stream's trim key", async () => {
		const topic = uniqueTopic();
		const stream = topicStreamKey(topic);
		const ids = await server.streams.append(stream, 3);
		await server.groupOf(chargeOf(topic)).skipToEnd();
		await control.set(acknowledgedTrimKey(topic, stream), "another", {
			expiration: { type: "PX", value: 60_000 },
		});

		await trims.run({ control, topic, stream });

		expect(await server.streams.ids(stream)).toEqual(ids);
	});

	describe("when acknowledgements arrive within a second of its last run", () => {
		it("runs once, at the end of that second", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			const key = acknowledgedTrimKey(topic, stream);
			const { trim, clock } = trims.open({ control, topic, stream });
			await server.streams.append(stream, 1);
			await server.groupOf(chargeOf(topic)).skipToEnd();
			trim.acknowledged();
			await pollUntil(
				"the first run empties the stream",
				async () => {
					const ids = await server.streams.ids(stream);
					return ids.length === 0;
				},
				5_000,
				systemClock,
			);
			await control.del(key);
			await server.streams.append(stream, 2);
			await server.groupOf(chargeOf(topic)).skipToEnd();

			trim.acknowledged();
			trim.acknowledged();
			await claimAndRunReplied(control);
			const existing = await control.exists(key);
			const ranWithinTheSecond = existing === 1;
			const scheduled = clock.pendingTimers;
			clock.advance(1_000);
			await trim.stop();

			expect({
				ranWithinTheSecond,
				scheduled,
				remaining: await server.streams.ids(stream),
			}).toEqual({ ranWithinTheSecond: false, scheduled: 1, remaining: [] });
		});

		describe("when the clock reads fractions of a millisecond", () => {
			it("runs at the end of that second", async () => {
				const topic = uniqueTopic();
				const stream = topicStreamKey(topic);
				const { trim, clock } = trims.open({ control, topic, stream });
				await server.streams.append(stream, 1);
				await server.groupOf(chargeOf(topic)).skipToEnd();
				trim.acknowledged();
				await pollUntil(
					"the first run empties the stream",
					async () => {
						const ids = await server.streams.ids(stream);
						return ids.length === 0;
					},
					5_000,
					systemClock,
				);
				await control.del(acknowledgedTrimKey(topic, stream));
				await server.streams.append(stream, 1);
				await server.groupOf(chargeOf(topic)).skipToEnd();
				clock.advance(0.5);

				trim.acknowledged();
				clock.advance(1_000);
				await trim.stop();

				expect(await server.streams.ids(stream)).toEqual([]);
			});
		});
	});

	describe("when another instance holds the stream's trim key", () => {
		it("runs again a second later, as that instance's run may have begun before this acknowledgement", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.append(stream, 3);
			await server.groupOf(chargeOf(topic)).skipToEnd();
			const key = acknowledgedTrimKey(topic, stream);
			await control.set(key, "another", {
				expiration: { type: "PX", value: 60_000 },
			});
			const { trim, clock } = trims.open({ control, topic, stream });
			trim.acknowledged();
			await pollUntil(
				"the run finds the key held",
				() => clock.pendingTimers === 1,
				5_000,
				systemClock,
			);
			await control.del(key);

			clock.advance(1_000);
			await pollUntil(
				"the second run takes the key",
				async () => {
					const existing = await control.exists(key);
					return existing === 1;
				},
				5_000,
				systemClock,
			);
			await trim.stop();

			expect(await server.streams.ids(stream)).toEqual([]);
		});
	});

	describe("when stopped while another instance holds the stream's trim key", () => {
		it("leaves no run behind", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.append(stream, 1);
			await control.set(acknowledgedTrimKey(topic, stream), "another", {
				expiration: { type: "PX", value: 60_000 },
			});

			const run = await trims.run({ control, topic, stream });

			expect(run.clock.pendingTimers).toBe(0);
		});
	});

	describe("when stopped while it removes a backlog", () => {
		it("removes no chunk after the one it is at", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await storeInNodes(server.client, DEFAULT_NODES, {
				stream,
				count: CHUNK_ENTRIES + 200,
			});
			await server.groupOf(chargeOf(topic)).skipToEnd();
			const held = heldAtGroupsRead(control);
			const opened = trims.open({ control: held.connection, topic, stream });
			opened.trim.acknowledged();
			await held.reached;

			const stopped = opened.trim.stop();
			held.release();
			await stopped;

			expect(await control.xLen(stream)).toBe(200);
		});
	});

	describe("when a retire has deleted the stream", () => {
		it("reports no failure", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);

			const run = await trims.run({ control, topic, stream });

			expect(run.failures).toEqual([]);
		});
	});

	describe("when a step of its run fails", () => {
		it("reports the failure", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await control.set(stream, "not a stream");

			const run = await trims.run({ control, topic, stream });

			expect(run.failures).toEqual([errorReply("WRONGTYPE")]);
		});
	});

	describe("when its user may not trim the stream", () => {
		it("reports the refusal once, for permission, and runs no trim a period later", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			const key = acknowledgedTrimKey(topic, stream);
			await server.streams.append(stream, 1);
			await server.groupOf(chargeOf(topic)).skipToEnd();
			await using denied = await connectionWithout(server, "xtrim");
			const { trim, clock, failures } = trims.open({
				control: denied.connection,
				topic,
				stream,
			});
			trim.acknowledged();
			await pollUntil(
				"the trim is refused",
				() => failures.length > 0,
				5_000,
				systemClock,
			);
			await control.del(key);

			clock.advance(1_000);
			trim.acknowledged();
			await trim.stop();

			const existing = await control.exists(key);
			expect({
				failures,
				ranAgain: existing === 1,
			}).toEqual({
				failures: [
					expect.objectContaining({
						constructor: SweepRefusedError,
						reason: "permission",
						cause: errorReply("NOPERM"),
					}),
				],
				ranAgain: false,
			});
		});

		it("trims again once five minutes have passed since it was given the right", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.append(stream, 1);
			await server.groupOf(chargeOf(topic)).skipToEnd();
			await using denied = await connectionWithout(server, "xtrim");
			const { trim, clock, failures } = trims.open({
				control: denied.connection,
				topic,
				stream,
			});
			trim.acknowledged();
			await pollUntil(
				"the trim is refused",
				() => failures.length > 0,
				5_000,
				systemClock,
			);
			await denied.grant(["+xtrim"]);
			await control.del(acknowledgedTrimKey(topic, stream));
			clock.advance(FIVE_MINUTES_MS);

			trim.acknowledged();
			await trim.stop();

			expect(await server.streams.ids(stream)).toEqual([]);
		});

		it("runs no trim that waited behind the refused one", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.append(stream, 1);
			await server.groupOf(chargeOf(topic)).skipToEnd();
			await using denied = await connectionWithout(server, "xtrim");
			const held = heldAtGroupsRead(denied.connection);
			const { trim, clock, failures } = trims.open({
				control: held.connection,
				topic,
				stream,
			});
			trim.acknowledged();
			await held.reached;
			trim.acknowledged();
			clock.advance(1_000);
			await control.del(acknowledgedTrimKey(topic, stream));

			held.release();
			await trim.stop();

			expect(failures).toEqual([
				expect.objectContaining({ constructor: SweepRefusedError }),
			]);
		});
	});

	describe("when its connection is down", () => {
		it("reports that the server is unavailable", async () => {
			const topic = uniqueTopic();
			await using denied = await connectionWithout(server, "xtrim");
			denied.connection.destroy();

			const trimmed = await trims.run({
				control: denied.connection,
				topic,
				stream: topicStreamKey(topic),
			});

			expect(trimmed.failures).toEqual([
				expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "unavailable",
				}),
			]);
		});
	});

	describe("when a group is destroyed while it reads", () => {
		it("trims to the groups that remain", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			const ids = await server.streams.append(stream, 4);
			const charge = server.groupOf(chargeOf(topic));
			const audit = server.groupOf(billingSubscription(topic, "audit"));
			await charge.create();
			const delivered = await charge.read(2);
			await charge.acknowledge(...delivered);
			await audit.create();
			await audit.read(1);
			const connection = afterGroupsRead(control, async () => {
				await audit.destroy();
			});

			const run = await trims.run({
				control: connection,
				topic,
				stream,
			});

			expect({
				remaining: await server.streams.ids(stream),
				failures: run.failures,
			}).toEqual({
				remaining: ids.slice(2),
				failures: [],
			});
		});
	});
});
