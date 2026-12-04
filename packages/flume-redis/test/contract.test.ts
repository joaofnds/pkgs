import {
	BrokerProfile,
	brokerContractTests,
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

brokerContractTests(redis, skeletonCases);
