import {
	Broker,
	BrokerSetting,
	FlumeInstance,
	Subscription,
	Topic,
} from "@joaofnds/flume";

export interface BrokerServer<B extends Broker = Broker> {
	broker(instance: FlumeInstance): B;
	/**
	 * Creates the topic outside flume with every broker-enforced setting the
	 * broker has made to differ from flume's declaration, and returns those.
	 */
	createDriftedTopic(topic: Topic): Promise<readonly BrokerSetting[]>;
	/** Deletes the topic's stream outside flume, as an operator would. */
	deleteTopic(topic: Topic): Promise<void>;
	/** Deletes a competing subscription's position outside flume. */
	deletePosition(subscription: Subscription): Promise<void>;
	close(): Promise<void>;
}

export interface BrokerProfile<B extends Broker = Broker> {
	readonly name: string;
	readonly deliveryTimeoutMs: number;
	/** How long after its retry delay has passed a retried delivery may start. */
	readonly retryLatenessMs: number;
	server(): BrokerServer<B>;
}
