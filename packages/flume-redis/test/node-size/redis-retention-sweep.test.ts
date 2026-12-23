import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ParkedExpiry } from "@joaofnds/flume";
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

describe(RedisRetentionSweep, () => {
	let server: InspectedServer;
	let sweep: OpenedSweep;

	beforeAll(async () => {
		server = await InspectedServer.connect();
		sweep = await OpenedSweep.open("sweep-node-size");
	});

	afterAll(async () => {
		server.disconnect();
		await sweep[Symbol.asyncDispose]();
	});

	describe("when a chunk removes more pending entries than one reply lists", () => {
		it("counts a gap of unknown size beside what the reply listed", async () => {
			const charge = await pendingInNodes(server, ONE_NODE, 10_002);

			await sweep.runs.run(charge.topic, { cutoffServerMs: 10_003 });

			expect(await sweep.runs.totalsOf(charge)).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(10_001),
				unknown: 1,
			});
		});
	});

	describe("when one reply lists them all", () => {
		it("counts each pending entry a chunk removed", async () => {
			const charge = await pendingInNodes(server, ONE_NODE, 10_000);

			await sweep.runs.run(charge.topic, { cutoffServerMs: 10_001 });

			expect(await sweep.runs.totalsOf(charge)).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(10_000),
			});
		});
	});

	describe("when the reply lists pending entries past what the chunk removed", () => {
		it("counts exactly", async () => {
			const charge = await pendingInNodes(server, DEFAULT_NODES, 10_050);

			await sweep.runs.run(charge.topic, { cutoffServerMs: 10_051 });

			expect(await sweep.runs.totalsOf(charge)).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(10_050),
			});
		});
	});

	describe("when one node holds the parking", () => {
		it("expires and counts every parked entry past its age", async () => {
			const charge = chargeOf(uniqueTopic());
			await storeInNodes(server.client, ONE_NODE, {
				stream: parkingStreamKey(charge),
				count: 10_050,
			});
			const expired: ParkedExpiry[] = [];

			await sweep.runs.run(charge.topic, {
				cutoffServerMs: 1,
				parkings: [{ subscription: charge, cutoffServerMs: 10_051 }],
				expired: (expiry) => expired.push(expiry),
			});

			expect({
				expired,
				left: await server.client.xLen(parkingStreamKey(charge)),
			}).toEqual({
				expired: [{ subscription: charge, count: 10_050, bound: "exact" }],
				left: 0,
			});
		});
	});
});
