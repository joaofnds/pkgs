import { brokerContractTests } from "../src";
import { fakeBrokerServer } from "./fake-broker-server";

brokerContractTests({
	name: "FakeBroker",
	deliveryTimeoutMs: 200,
	retryLatenessMs: 0,
	server: () => fakeBrokerServer(),
});
