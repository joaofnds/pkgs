import { expect, it } from "bun:test";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { fetchOptionsFor } from "./consume-options";

it("uses one reserved slot and shortens the poll and heartbeat to fit its lease", () => {
	expect(fetchOptionsFor(1, 15000, 5000)).toEqual({
		max_messages: 1,
		expires: 5000,
		idle_heartbeat: 2500,
		bind: true,
	});
});
it("keeps a shorter explicit heartbeat", () => {
	expect(fetchOptionsFor(4, 500, 5000)).toEqual({
		max_messages: 4,
		expires: 1000,
		idle_heartbeat: 500,
		bind: true,
	});
});
it("rejects a pull window below the native minimum", () => {
	expect(() => fetchOptionsFor(1, 500, 999)).toThrow(
		InvalidFlumeConfigurationError,
	);
});
