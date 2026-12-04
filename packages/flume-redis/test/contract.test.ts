import { describe, it } from "bun:test";
import {
	BrokerProfile,
	runContractCase,
	skeletonCases,
} from "@joaofnds/flume-tck";
import { redisBroker } from "../src/index";
import { brokerUrl } from "./broker-url";

const redis: BrokerProfile = {
	name: "Redis",
	deliveryTimeoutMs: 10_000,
	server: () => ({
		broker: redisBroker({ url: brokerUrl() }),
		close: async () => {},
	}),
};

describe("Redis broker contract", () => {
	it.each(Object.entries(skeletonCases))("%s", (_, contractCase) =>
		runContractCase(redis, contractCase),
	);
});
