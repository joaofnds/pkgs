import { brokerContractTests } from "@joaofnds/flume-tck";
import { RedisStreamsBroker } from "../src/index";
import { BrokerHarness } from "./support/harness";

const REDIS_URL = "redis://localhost:6381";
const TEST_RECLAIM = {
	interval: 50,
	minIdleTime: 750,
	throughputThreshold: 1_000_000,
};
const FAST_BROADCAST = { heartbeatInterval: 25, heartbeatTtl: 100 };

brokerContractTests<RedisStreamsBroker>("RedisStreamsBroker", {
	capabilities: {
		redelivery: true,
		startFromBeginning: true,
		broadcast: true,
		redrive: true,
	},
	async makeBroker(options) {
		const broker = new RedisStreamsBroker({
			redis: { url: REDIS_URL },
			readTimeout: 100,
			readCount: 1,
			reclaim: TEST_RECLAIM,
			broadcast: FAST_BROADCAST,
			reaper: { interval: 1000, trim: false },
			consumerName: options?.consumerName,
			instanceId: options?.instanceId,
		});
		await broker.connect();
		return broker;
	},
	closeBroker: (broker) => broker.close(),
	async provision(topic) {
		await using admin = await BrokerHarness.start();
		await admin.provision(topic);
	},
	redrive: (broker, args) => broker.redriveDeadLetters(args),
	quietWindowMs: 1_000,
});
