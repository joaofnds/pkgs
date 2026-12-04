import { describe, it } from "bun:test";
import {
	BrokerProfile,
	runContractCase,
	skeletonCases,
} from "@joaofnds/flume-tck";
import { natsBroker } from "../src/index";
import { brokerUrl } from "./broker-url";

const nats: BrokerProfile = {
	name: "NATS",
	deliveryTimeoutMs: 10_000,
	server: () => ({
		broker: natsBroker({ servers: [brokerUrl()] }),
		close: async () => {},
	}),
};

describe("NATS broker contract", () => {
	it.each(Object.entries(skeletonCases))("%s", (_, contractCase) =>
		runContractCase(nats, contractCase),
	);
});
