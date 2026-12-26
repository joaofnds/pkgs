import { describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";

import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";
import { listedConsumers } from "./listed-consumers";
import { FakeConsumerList } from "./test-support/fake-consumer-list";
import { namesListedBy } from "./test-support/names-listed-by";

const STREAM = "flume__orders";

describe(listedConsumers, () => {
	it("lists no consumer of a stream that has none", async () => {
		const server = new FakeConsumerList({ names: [], pageSize: 2 });

		expect(await namesListedBy(server, STREAM)).toEqual([]);
	});

	it("lists every page once, each request starting at the last consumer of the page before", async () => {
		const names = ["a", "b", "c", "d", "e", "f"];
		const server = new FakeConsumerList({ names, pageSize: 3 });

		expect({
			listed: await namesListedBy(server, STREAM),
			offsets: server.offsets,
		}).toEqual({ listed: names, offsets: [0, 2, 4] });
	});

	it("lists every consumer when each page adds one", async () => {
		const names = ["a", "b", "c", "d"];
		const server = new FakeConsumerList({ names, pageSize: 2 });

		expect(await namesListedBy(server, STREAM)).toEqual(names);
	});

	it("lists a consumer created after the page before", async () => {
		const server = new FakeConsumerList({
			names: ["a", "b", "c", "d"],
			pageSize: 3,
			changes: [{ before: 2, change: (names) => names.push("e") }],
		});

		expect(await namesListedBy(server, STREAM)).toEqual([
			"a",
			"b",
			"c",
			"d",
			"e",
		]);
	});

	describe("when a page brings no consumer past the one before", () => {
		it("rejects", async () => {
			const server = new FakeConsumerList({ names: ["a", "b"], pageSize: 1 });

			expect(await rejectionOf(listedConsumers(server, STREAM))).toBeInstanceOf(
				ConsumerListIncompleteError,
			);
		});
	});

	describe("when a consumer deleted between two pages moved a later one past them", () => {
		it("rejects", async () => {
			const server = new FakeConsumerList({
				names: ["a", "b", "c", "d", "e"],
				pageSize: 3,
				changes: [{ before: 2, change: (names) => names.splice(0, 1) }],
			});

			expect(await rejectionOf(listedConsumers(server, STREAM))).toBeInstanceOf(
				ConsumerListIncompleteError,
			);
		});
	});

	describe("when a consumer's server does not answer", () => {
		it("rejects naming each such consumer", async () => {
			const server = new FakeConsumerList({
				names: ["a", "b", "c"],
				pageSize: 3,
				unanswered: ["b"],
			});

			expect(await rejectionOf(listedConsumers(server, STREAM))).toEqual(
				expect.objectContaining({
					constructor: ConsumerListIncompleteError,
					stream: STREAM,
					missing: ["b"],
				}),
			);
		});
	});
});
