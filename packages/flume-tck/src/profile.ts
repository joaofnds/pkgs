import { Clock, CountBound, Random, Topic } from "@joaofnds/flume";
import {
	Broker,
	BrokerSetting,
	FlumeInstance,
	Subscription,
} from "@joaofnds/flume/adapter";

export interface LosingADelivery<B extends Broker = Broker> {
	/** Returns brokers through which the server counts the subscription's next delivery but never hands it to the consumer, as a reply lost in transit would. */
	readonly broker: (instance: FlumeInstance) => B;
	/** How long the adapter may take to give up on the reply that carried the lost delivery, after which it reads the delivery again once its lease has ended. */
	readonly readAgainWithinMs: number;
}

export interface BrokerServer<B extends Broker = Broker> {
	/** What the case's instances and waits run on. */
	readonly clock: Clock;
	readonly random: Random;
	broker(instance: FlumeInstance): B;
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
	deleteTopic(topic: Topic): Promise<void>;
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
	topicHeld(topic: Topic): Promise<boolean>;
	/** How many messages the topic holds, zero once it is gone. */
	topicLength(topic: Topic): Promise<number>;
	/** Each part of the subscription's position and parking that the backend holds, by the backend's own name for it. */
	positionParts(subscription: Subscription): Promise<readonly string[]>;
	pendingDeliveries(subscription: Subscription): Promise<number>;
	deleteParking(subscription: Subscription): Promise<void>;
	/**
	 * Makes the broker refuse writes to the subscription's parking stream
	 * while the stream stays, as a server out of memory or a full stream
	 * would, and returns a function that lets them through again.
	 */
	refuseParkingWrites(subscription: Subscription): Promise<() => Promise<void>>;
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
