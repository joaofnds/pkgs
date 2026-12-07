import { describe, expect, it } from "bun:test";
import { misplacedCommands } from "./connection-kinds";

describe(misplacedCommands, () => {
	it("finds nothing misplaced when each connection sends only what its kinds send", () => {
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

	it("reports a command its connection's kinds do not send, once per connection kind", () => {
		const sent = [
			{ connection: "flume:a1:control", signature: "queued XADD park *" },
			{ connection: "flume:b2:control", signature: "queued XADD park *" },
			{ connection: "flume:a1:transaction", signature: "XACK stream" },
		];

		expect(misplacedCommands(sent)).toEqual([
			{ connection: "control", signature: "queued XADD park *" },
			{ connection: "transaction", signature: "XACK stream" },
		]);
	});

	it("tells the publishing connection from a deduplication connection", () => {
		const sent = [
			{ connection: "flume:a1:publish", signature: "queued XADD stream *" },
			{ connection: "flume:a1:publish:1", signature: "XADD stream *" },
		];

		expect(misplacedCommands(sent)).toEqual([
			{ connection: "publishing", signature: "queued XADD stream *" },
			{ connection: "deduplication", signature: "XADD stream *" },
		]);
	});

	it("passes the driver's interval ping that lands while a WATCH is open", () => {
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
});
