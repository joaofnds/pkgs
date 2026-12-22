import { describe, expect, it } from "bun:test";
import { rejectionOf } from "../test/rejection-of";
import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";
import { listedConsumers } from "./listed-consumers";
import { PagedConsumerList } from "./test-support/paged-consumer-list";

const STREAM = "flume__orders";

async function namesListedBy(server: PagedConsumerList): Promise<string[]> {
	return (await listedConsumers(server, STREAM)).map(({ name }) => name);
}

describe(listedConsumers, () => {
	it("lists no consumer of a stream that has none", async () => {
		const server = new PagedConsumerList({ names: [], pageSize: 2 });

		expect(await namesListedBy(server)).toEqual([]);
	});

	it("lists every page once, each request starting at the last consumer of the page before", async () => {
		const names = ["a", "b", "c", "d", "e", "f"];
		const server = new PagedConsumerList({ names, pageSize: 3 });

		expect({
			listed: await namesListedBy(server),
			offsets: server.offsets,
		}).toEqual({ listed: names, offsets: [0, 2, 4] });
	});

	it("rejects naming each consumer whose server did not answer", async () => {
		const server = new PagedConsumerList({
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

	it("rejects when a consumer deleted between two pages moved a later one past them", async () => {
		const server = new PagedConsumerList({
			names: ["a", "b", "c", "d", "e"],
			pageSize: 3,
			changes: [{ before: 2, change: (names) => names.splice(0, 1) }],
		});

		expect(await rejectionOf(listedConsumers(server, STREAM))).toBeInstanceOf(
			ConsumerListIncompleteError,
		);
	});

	it("rejects when a page brings no consumer past the one before", async () => {
		const server = new PagedConsumerList({ names: ["a", "b"], pageSize: 1 });

		expect(await rejectionOf(listedConsumers(server, STREAM))).toBeInstanceOf(
			ConsumerListIncompleteError,
		);
	});

	it("lists a consumer created after the page before", async () => {
		const server = new PagedConsumerList({
			names: ["a", "b", "c", "d"],
			pageSize: 3,
			changes: [{ before: 2, change: (names) => names.push("e") }],
		});

		expect(await namesListedBy(server)).toEqual(["a", "b", "c", "d", "e"]);
	});
});
