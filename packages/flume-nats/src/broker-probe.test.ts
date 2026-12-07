import { describe, expect, it } from "bun:test";
import { BrokerProbe } from "./broker-probe";

describe("BrokerProbe", () => {
	it("has the connection events as its only members", () => {
		const members: Record<keyof BrokerProbe, true> = {
			connected: true,
			disconnected: true,
			reconnected: true,
			statusWatchFailed: true,
			abandonedConnectionFailed: true,
		};

		expect(Object.keys(members)).toHaveLength(5);
	});
});
