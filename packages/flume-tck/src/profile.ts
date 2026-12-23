import {
	Broker,
	BrokerSetting,
	CountBound,
	FlumeInstance,
	Subscription,
	Topic,
} from "@joaofnds/flume";

export interface LosingADelivery<B extends Broker = Broker> {
	/** Returns brokers through which the server counts the subscription's next delivery but never hands it to the consumer, as a reply lost in transit would. */
	readonly broker: (instance: FlumeInstance) => B;
	/** How long the adapter may take to give up on the reply that carried the lost delivery, after which it reads the delivery again once its lease has ended. */
	readonly readAgainWithinMs: number;
}

export interface BrokerServer<B extends Broker = Broker> {
	broker(instance: FlumeInstance): B;
	/** Returns brokers with the adapter's publish deduplication on. */
	deduplicating(instance: FlumeInstance): B;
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
	losingADelivery(subscription: Subscription): Promise<LosingADelivery<B>>;
	/** Deletes the topic's stream outside flume, as an operator would. */
	deleteTopic(topic: Topic): Promise<void>;
	/** Deletes a competing subscription's position outside flume. */
	deletePosition(subscription: Subscription): Promise<void>;
	/** Deletes one instance's position on a broadcast subscription outside flume, as the instances that observe it dead do. Deleting one that is gone succeeds, as a retire may delete it first. */
	deleteInstancePosition(
		subscription: Subscription,
		instanceId: string,
	): Promise<void>;
	/** Whether one instance's position on a broadcast subscription was removed, by flume or by the broker, read while the instance cannot create it again, as while it is paused. */
	instancePositionRemoved(
		subscription: Subscription,
		instanceId: string,
	): Promise<boolean>;
	/** How many deliveries of a competing subscription the broker holds unacknowledged. */
	pendingDeliveries(subscription: Subscription): Promise<number>;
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
	/** The bound of a sweep's gap counts when no subscription reads the topic while the sweep removes. */
	readonly gapCountBound: CountBound;
	/** Whether the broker caps a topic's bytes. One that cannot refuses a declaration with `maxBytes`. */
	readonly capsTopicBytes: boolean;
	/** Opens the server for one case. Cases run at the same time on one server, so what a case makes it do reaches no other case. */
	server(): Promise<BrokerServer<B>>;
}
