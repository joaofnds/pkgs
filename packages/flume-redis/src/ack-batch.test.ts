import { expect, it } from "bun:test";
import { SettlementUnconfirmedError } from "@joaofnds/flume";
import { AckBatch } from "./ack-batch";

it("issues no command for an empty batch", async () => {
	const sent: string[][] = [];

	await new AckBatch().submit(async (ids) => {
		sent.push(ids);
		return ids.length;
	});

	expect(sent).toEqual([]);
});

it("submits healthy siblings after another entry loses settlement authority", async () => {
	const batch = new AckBatch();
	const expired = new Error("expired");
	const denied = batch.add("1-0", () => {
		throw expired;
	});
	const healthy = batch.add("2-0", () => {});
	const sent: string[][] = [];
	const results = Promise.allSettled([denied, healthy]);

	await batch.submit(async (ids) => {
		sent.push(ids);
		return ids.length;
	});

	expect(sent).toEqual([["2-0"]]);
	expect(await results).toEqual([
		{ status: "rejected", reason: expect.any(SettlementUnconfirmedError) },
		{ status: "fulfilled", value: undefined },
	]);
});

it("rechecks siblings when an expiration listener revokes the binding during the flush", async () => {
	const batch = new AckBatch();
	const stop = new AbortController();
	const earlier = batch.add("1-0", () => stop.signal.throwIfAborted());
	const expired = batch.add("2-0", () => {
		stop.abort();
		throw new Error("expired");
	});
	const results = Promise.allSettled([earlier, expired]);
	const calls: string[][] = [];

	await batch.submit(async (ids) => {
		calls.push(ids);
		return ids.length;
	});

	expect(calls).toEqual([]);
	expect((await results).map((item) => item.status)).toEqual([
		"rejected",
		"rejected",
	]);
});
