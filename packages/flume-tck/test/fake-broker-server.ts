import { Clock, Topic } from "@joaofnds/flume";
import {
	BrokerSetting,
	FlumeInstance,
	Subscription,
} from "@joaofnds/flume/adapter";
import { FakeBroker, FakeRandom, FakeServer } from "@joaofnds/flume/testing";

import { BrokerServer } from "../src";
import { Decorate } from "./mutant";
import { positionParts } from "./position-parts";

const DRIFTED_TOPIC_SETTINGS: readonly BrokerSetting[] = [
	{ field: "max_msgs", declared: -1, actual: 10 },
	{ field: "replicas", declared: 1, actual: 1 },
];

export interface FakeBrokerServerOptions {
	readonly clock: Clock;
	readonly server: FakeServer;
	readonly decorate: Decorate;
}

export function fakeBrokerServer({
	clock,
	server,
	decorate,
}: FakeBrokerServerOptions): BrokerServer {
	const altered = (
		instance: FlumeInstance,
		alter: (healthy: FakeBroker) => void,
	) => {
		const healthy = server.connect(instance);

		alter(healthy);

		return decorate(healthy);
	};
	return {
		clock,
		random: new FakeRandom(),
		broker: (instance: FlumeInstance) => decorate(server.connect(instance)),
		deduplicating: (instance: FlumeInstance) =>
			altered(instance, (healthy) => healthy.deduplicatePublishes()),
		refusingAcknowledgements: async () => (instance: FlumeInstance) =>
			altered(instance, (healthy) => {
				const refusal = new Error("the server refuses acknowledgements");

				healthy.failAcksWith(refusal);
				healthy.failParkAcknowledgementsWith(refusal);
			}),
		losingADelivery: async () => ({
			broker: (instance: FlumeInstance) =>
				altered(instance, (healthy) => healthy.loseNextDelivery()),
			readAgainWithinMs: 0,
		}),
		createDriftedTopic: async (topic: Topic) => {
			server.state.seedTopic(topic, DRIFTED_TOPIC_SETTINGS);
			return [DRIFTED_TOPIC_SETTINGS[0]];
		},
		deleteTopic: async (topic: Topic) => server.state.deleteTopic(topic),
		deletePosition: async (subscription: Subscription) =>
			server.state.deletePosition(subscription),
		deleteInstancePosition: async (
			subscription: Subscription,
			instanceId: string,
		) => server.state.deleteInstancePosition({ subscription, instanceId }),
		instancePositionRemoved: async (
			subscription: Subscription,
			instanceId: string,
		) => server.state.instancePositionRemoved({ subscription, instanceId }),
		topicHeld: async (topic: Topic) =>
			server.state.inspectTopic(topic).kind === "present",
		topicLength: async (topic: Topic) => server.state.topicLength(topic),
		positionParts: async (subscription: Subscription) =>
			positionParts(server, subscription),
		pendingDeliveries: async (subscription: Subscription) =>
			server.state.pendingDeliveries(subscription),
		deleteParking: async (subscription: Subscription) =>
			server.state.deleteParking(subscription),
		refuseParkingWrites: async (subscription: Subscription) => {
			const allow = server.state.refuseParkingWith(
				subscription,
				new Error("the parking stream refuses writes"),
			);
			return async () => allow();
		},
		storeParkedRecord: async (subscription: Subscription, record: Uint8Array) =>
			server.state.recordParked(subscription, record),
		close: async () => {},
	};
}
