import {
	BrokerProfile,
	brokerContractTests,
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

brokerContractTests(nats, skeletonCases);
