import { LossyNetwork } from "@joaofnds/flume-test-support";
import { brokerContractTests } from "../../src";
import { MemoryBrokerNetwork, Mutation } from "./memory-broker";

const modes: readonly (Mutation | "lossy")[] = [
	"healthy",
	"lossy",
	"all-to-one",
	"later-duplicate",
	"missing-stop",
	"late-history",
	"enroll-at-attach",
];
const mutation = modes.find((mode) => mode === process.env.FLUME_TCK_MUTATION);
if (!mutation) throw new Error("unknown FLUME_TCK_MUTATION");

const network =
	mutation === "lossy" ? undefined : new MemoryBrokerNetwork(mutation);
const lossy = new LossyNetwork();
brokerContractTests(mutation, {
	capabilities: {
		redelivery: true,
		startFromBeginning: true,
		broadcast: true,
		redrive: false,
	},
	provisionSubscription: network
		? async (_manifest, member) => network.enroll(member)
		: undefined,
	async makeBroker(options) {
		const instance = options?.instanceId ?? "default";
		if (network) return network.connect(options.instanceId);

		return { ...lossy.broker(instance), async close() {} };
	},
	closeBroker: (broker) => broker.close(),
	quietWindowMs: 80,
	deliveryTimeoutMs: 350,
});
