import { FakeBroker } from "@joaofnds/flume/testing";
import { brokerContractTests } from "../src";

brokerContractTests({
	name: "FakeBroker",
	deliveryTimeoutMs: 200,
	connect: async () => new FakeBroker(),
	disconnect: async () => {},
});
