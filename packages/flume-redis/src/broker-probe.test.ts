import { describe, expect, it } from "bun:test";
import { BrokerProbe } from "./broker-probe";

describe("BrokerProbe", () => {
	it("has the connection events and the three start reports as its only members", () => {
		const members: Record<keyof BrokerProbe, true> = {
			connected: true,
			disconnected: true,
			reconnected: true,
			memoryUnbounded: true,
			nodeSizeUnknown: true,
			confirmUnreachable: true,
		};

		expect(Object.keys(members)).toHaveLength(6);
	});
});
