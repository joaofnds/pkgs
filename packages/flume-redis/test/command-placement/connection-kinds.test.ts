import { describe, expect, it } from "bun:test";

import { connectionKindsSeen, misplacedCommands } from "./connection-kinds";

describe(misplacedCommands, () => {
	it("reports a command its connection's kinds do not send, once per connection kind", () => {
		const sent = [
			{ connection: "flume:a1:control", signature: "queued XADD park *" },
			{ connection: "flume:b2:control", signature: "queued XADD park *" },
			{ connection: "flume:a1:transaction", signature: "XACK stream" },
		];

		expect(misplacedCommands(sent)).toEqual([
			{ kind: "control", signature: "queued XADD park *" },
			{ kind: "transaction", signature: "XACK stream" },
		]);
	});

	it("tells the publishing connection from a deduplication connection", () => {
		const sent = [
			{ connection: "flume:a1:publish", signature: "queued XADD stream *" },
			{ connection: "flume:a1:publish:1", signature: "XADD stream *" },
		];

		expect(misplacedCommands(sent)).toEqual([
			{ kind: "publishing", signature: "queued XADD stream *" },
			{ kind: "deduplication", signature: "XADD stream *" },
		]);
	});

	it("reports every command of a flume connection of no known kind", () => {
		const sent = [{ connection: "flume:a1:archive", signature: "TIME" }];

		expect(misplacedCommands(sent)).toEqual([
			{ kind: "unknown", signature: "TIME" },
		]);
	});

	it("passes the ping of a close that lands while a WATCH is open", () => {
		const sent = [
			{ connection: "flume:a1:transaction", signature: "watched PING" },
		];

		expect(misplacedCommands(sent)).toEqual([]);
	});

	it("passes over a connection flume did not open", () => {
		const sent = [
			{ connection: "", signature: "XREADGROUP stream" },
			{ connection: "operator", signature: "queued XADD park *" },
		];

		expect(misplacedCommands(sent)).toEqual([]);
	});

	describe("when each connection sends only what its kinds send", () => {
		it("finds nothing misplaced", () => {
			const sent = [
				{
					connection: "flume:a1:read:orders:ns:billing",
					signature: "XREADGROUP stream",
				},
				{ connection: "flume:a1:publish", signature: "XADD stream *" },
				{ connection: "flume:a1:publish:2", signature: "queued XADD stream *" },
				{ connection: "flume:a1:control", signature: "XACK stream" },
				{ connection: "flume:a1:transaction", signature: "queued XADD park *" },
			];

			expect(misplacedCommands(sent)).toEqual([]);
		});
	});
});

describe(connectionKindsSeen, () => {
	it("lists each kind of flume connection that sent a command once", () => {
		const sent = [
			{ connection: "flume:a1:control", signature: "TIME" },
			{ connection: "flume:b2:control", signature: "XACK stream" },
			{ connection: "flume:a1:publish:1", signature: "WATCH emit" },
			{ connection: "operator", signature: "GET topic" },
		];

		expect(connectionKindsSeen(sent)).toEqual(["deduplication", "control"]);
	});
});
