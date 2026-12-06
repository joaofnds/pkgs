import { SystemClock } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { brokerContractTests, byteLimitRefusalCases } from "../src";
import { fakeBrokerServer } from "./fake-broker-server";

const KIT = {
	deliveryTimeoutMs: 200,
	retryLatenessMs: 0,
	gapCountBound: "exact",
} as const;

brokerContractTests({
	name: "FakeBroker",
	...KIT,
	server: () => fakeBrokerServer(),
});

brokerContractTests(
	{
		name: "FakeBroker that cannot cap a topic's bytes",
		...KIT,
		server: () =>
			fakeBrokerServer(
				undefined,
				new FakeServer({ clock: new SystemClock(), capsTopicBytes: false }),
			),
	},
	byteLimitRefusalCases,
);
