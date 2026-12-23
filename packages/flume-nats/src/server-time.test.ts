import { describe, expect, it } from "bun:test";
import { serverTimeMs } from "./server-time";
import { ServerTimeMissingError } from "./server-time-missing-error";

const config = { name: "flume__orders" };

describe(serverTimeMs, () => {
	it("reads the time the server answered at", () => {
		expect(serverTimeMs({ config, ts: "2026-01-01T00:00:01.5Z" })).toBe(
			Date.UTC(2026, 0, 1, 0, 0, 1, 500),
		);
	});

	it.each([undefined, "", "yesterday"])(
		"refuses stream info whose time reads %p",
		(ts) => {
			expect(() => serverTimeMs({ config, ts })).toThrow(
				ServerTimeMissingError,
			);
		},
	);
});
