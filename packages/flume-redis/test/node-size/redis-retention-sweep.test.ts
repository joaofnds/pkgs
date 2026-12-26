import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { runThenCleanUp } from "@joaofnds/flume-test-support";
import { ParkedExpiry } from "@joaofnds/flume/adapter";

import { parkingStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { chargeOf } from "../support/charge-of";
import { exact } from "../support/exact";
import { InspectedServer } from "../support/inspected-server";
import { NO_GAPS } from "../support/no-gaps";
import { OpenedSweep } from "../support/opened-sweep";
import { pendingInNodes } from "../support/pending-in-nodes";
import {
	DEFAULT_NODES,
	ONE_NODE,
	storeInNodes,
} from "../support/store-in-nodes";
import { uniqueTopic } from "../support/unique-topic";

const CHUNK_ENTRIES = 10_000;
const PENDING_LISTED = 10_001;
const OVER_A_CHUNK = CHUNK_ENTRIES + 50;

describe(RedisRetentionSweep, () => {
	let server: InspectedServer;
	let sweep: OpenedSweep;

	beforeAll(async () => {
		server = await InspectedServer.connect();
		sweep = await OpenedSweep.open("sweep-node-size");
	});

	afterAll(() =>
		runThenCleanUp(
			() => sweep[Symbol.asyncDispose](),
			[async () => server.disconnect()],
		),
	);

	describe("when one reply lists every pending entry a chunk removed", () => {
		it("counts each of them", async () => {
			const charge = await pendingInNodes(server, ONE_NODE, CHUNK_ENTRIES);

			await sweep.runs.run(charge.topic, { cutoffServerMs: CHUNK_ENTRIES + 1 });

			expect(await sweep.runs.maybeTotalsOf(charge)).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(CHUNK_ENTRIES),
			});
		});
	});

	describe("when a chunk removes more pending entries than one reply lists", () => {
		it("counts a gap of unknown size beside what the reply listed", async () => {
			const charge = await pendingInNodes(server, ONE_NODE, PENDING_LISTED + 1);

			await sweep.runs.run(charge.topic, {
				cutoffServerMs: PENDING_LISTED + 2,
			});

			expect(await sweep.runs.maybeTotalsOf(charge)).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(PENDING_LISTED),
				unknown: 1,
			});
		});
	});

	describe("when the reply lists pending entries past what the chunk removed", () => {
		it("counts exactly", async () => {
			const charge = await pendingInNodes(server, DEFAULT_NODES, OVER_A_CHUNK);

			await sweep.runs.run(charge.topic, { cutoffServerMs: OVER_A_CHUNK + 1 });

			expect(await sweep.runs.maybeTotalsOf(charge)).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(OVER_A_CHUNK),
			});
		});
	});

	describe("when one node holds the parking", () => {
		it("expires and counts every parked entry past its age", async () => {
			const charge = chargeOf(uniqueTopic());
			await storeInNodes(server.client, ONE_NODE, {
				stream: parkingStreamKey(charge),
				count: OVER_A_CHUNK,
			});
			const expired: ParkedExpiry[] = [];

			await sweep.runs.run(charge.topic, {
				cutoffServerMs: 1,
				parkings: [{ subscription: charge, cutoffServerMs: OVER_A_CHUNK + 1 }],
				expired: (expiry) => expired.push(expiry),
			});

			expect({
				expired,
				left: await server.client.xLen(parkingStreamKey(charge)),
			}).toEqual({
				expired: [
					{ subscription: charge, count: OVER_A_CHUNK, bound: "exact" },
				],
				left: 0,
			});
		});
	});
});
