import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { brokerContractTests } from "../src";

const LEASE_MS = 50;

brokerContractTests({
	name: "FakeBroker",
	deliveryTimeoutMs: 200,
	server: () => {
		const server = new FakeServer(LEASE_MS);
		return {
			broker: () => new FakeBroker(server),
			close: async () => {},
		};
	},
});
