import { FakeServer } from "@joaofnds/flume/testing";

import { brokerContractTests } from "../src";
import { contractCaseTests } from "../src/broker-contract-tests";
import { byteLimitRefusalCases } from "../src/cases/byte-limit-refusal-cases";
import { fakeBrokerServer } from "./fake-broker-server";
import { healthyBroker } from "./healthy-broker";
import { onTurningClock } from "./on-turning-clock";

const KIT = {
	deliveryTimeoutMs: 200,
	retryLatenessMs: 0,
	gapCountBound: "exact",
} as const;

brokerContractTests({
	name: "FakeBroker",
	...KIT,
	capsTopicBytes: true,
	server: async () =>
		onTurningClock((clock) =>
			fakeBrokerServer({
				clock,
				server: new FakeServer({ clock }),
				decorate: healthyBroker,
			}),
		),
});

contractCaseTests(
	{
		name: "FakeBroker that cannot cap a topic's bytes",
		...KIT,
		capsTopicBytes: false,
		server: async () =>
			onTurningClock((clock) =>
				fakeBrokerServer({
					clock,
					server: new FakeServer({ clock, capsTopicBytes: false }),
					decorate: healthyBroker,
				}),
			),
	},
	{ "byte limit": byteLimitRefusalCases },
);
