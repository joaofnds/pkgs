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
	 * Returns brokers through which the server refuses every acknowledgement,
	 * so a park that stores its dead letter before it acknowledges the
	 * original stops between the two, as an instance that dies there would.
	 */
	refusingAcknowledgements(): Promise<(instance: FlumeInstance) => B>;
	/**
	 * Creates the topic outside flume with every broker-enforced setting the
	 * broker has made to differ from flume's declaration, and returns those.
	 */
	createDriftedTopic(topic: Topic): Promise<readonly BrokerSetting[]>;
	/** Deletes the topic's stream outside flume, as an operator would. */
	deleteTopic(topic: Topic): Promise<void>;
	/** Deletes a competing subscription's position outside flume. */
	deletePosition(subscription: Subscription): Promise<void>;
	/** Deletes the stream that holds a competing subscription's parked messages outside flume, with what it holds. */
	deleteParking(subscription: Subscription): Promise<void>;
	/**
	 * Makes the broker refuse writes to the subscription's parking stream
	 * while the stream stays, as a server out of memory or a full stream
	 * would, and returns a function that lets them through again.
	 */
	refuseParkingWrites(subscription: Subscription): Promise<() => Promise<void>>;
	/** Stores `record` among a competing subscription's parked messages outside flume, as a foreign writer would. */
	storeParkedRecord(
		subscription: Subscription,
		record: Uint8Array,
	): Promise<void>;
	close(): Promise<void>;
}

export interface BrokerProfile<B extends Broker = Broker> {
	readonly name: string;
	readonly deliveryTimeoutMs: number;
	/** How long after its retry delay has passed a retried delivery may start. */
	readonly retryLatenessMs: number;
	server(): BrokerServer<B>;
}
