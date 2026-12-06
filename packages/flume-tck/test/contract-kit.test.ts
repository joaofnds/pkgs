import { brokerContractTests } from "../src";
import { fakeBrokerServer } from "./fake-broker-server";

brokerContractTests({
	name: "FakeBroker",
	deliveryTimeoutMs: 200,
	retryLatenessMs: 0,
	gapCountBound: "exact",
	server: () => fakeBrokerServer(),
});
