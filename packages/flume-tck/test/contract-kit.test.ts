import { SystemClock } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { brokerContractTests } from "../src";
import { contractCaseTests } from "../src/broker-contract-tests";
import { byteLimitRefusalCases } from "../src/cases/byte-limit-refusal-cases";
import { fakeBrokerServer } from "./fake-broker-server";

const KIT = {
	deliveryTimeoutMs: 200,
	retryLatenessMs: 0,
	gapCountBound: "exact",
} as const;

brokerContractTests({
	name: "FakeBroker",
	...KIT,
	capsTopicBytes: true,
	server: async () => fakeBrokerServer(),
});

contractCaseTests(
	{
		name: "FakeBroker that cannot cap a topic's bytes",
		...KIT,
		capsTopicBytes: false,
		server: async () =>
			fakeBrokerServer(
				undefined,
				new FakeServer({ clock: new SystemClock(), capsTopicBytes: false }),
			),
	},
	{ "byte limit": byteLimitRefusalCases },
);
