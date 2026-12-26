import { BrokerProfile } from "@joaofnds/flume-tck";

import { NatsContractServer } from "./support/nats-contract-server";

export const nats: BrokerProfile = {
	name: "NATS",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: 0,
	gapCountBound: "atMost",
	capsTopicBytes: true,
	server: () => NatsContractServer.open(),
};
