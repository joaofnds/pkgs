import { brokerContractTests } from "../src";
import { fakeBrokerServer } from "./fake-broker-server";

const LEASE_MS = 50;

brokerContractTests({
	name: "FakeBroker",
	deliveryTimeoutMs: 200,
	server: () => fakeBrokerServer(LEASE_MS),
});
