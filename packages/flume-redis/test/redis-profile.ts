import { BrokerProfile } from "@joaofnds/flume-tck";

import { REDELIVERY_CHECK_PERIOD_MS } from "../src/redelivery-check";
import { RedisContractServer } from "./support/redis-contract-server";

export const redis: BrokerProfile = {
	name: "Redis",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: REDELIVERY_CHECK_PERIOD_MS,
	gapCountBound: "exact",
	capsTopicBytes: false,
	server: () => RedisContractServer.open(),
};
