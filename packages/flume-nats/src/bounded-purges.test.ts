import { describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { purgeParkings, purgeTopic } from "./bounded-purges";
import { SpyPurges } from "./test-support/spy-purges";

const topic = new Topic("orders");
const unbounded = new AbortController().signal;

describe(purgeTopic, () => {
	it("purges a stream that holds more than 10,000 messages in steps of 10,000 sequences", async () => {
		const purges = new SpyPurges();

		await purgeTopic(
			purges,
			topic,
			{ first: 1, purgeBelow: 25_001, storedMessages: 10_001 },
			unbounded,
		);

		expect(purges.requested).toEqual([
			{ seq: 10_001 },
			{ seq: 20_001 },
			{ seq: 25_001 },
		]);
	});

	it("purges a stream that holds 10,000 messages at once, however far apart they are", async () => {
		const purges = new SpyPurges();

		await purgeTopic(
			purges,
			topic,
			{ first: 1, purgeBelow: 5_000_001, storedMessages: 10_000 },
			unbounded,
		);

		expect(purges.requested).toEqual([{ seq: 5_000_001 }]);
	});
});

describe(purgeParkings, () => {
	it("lists no expiry of a parking it removed nothing from", async () => {
		const purge = await purgeParkings(
			new SpyPurges(),
			topic,
			{ billing__charge: 5 },
			unbounded,
		);

		expect(purge).toEqual({ end: "finished", expiries: [] });
	});
});
