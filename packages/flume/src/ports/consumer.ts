import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";
import { ConsumerObservation } from "./consumer-observation";
import { FlumeInstance } from "./flume-instance";
import { ParkingStore } from "./parking-store";
import { Publisher } from "./publisher";
import { RetentionSweep } from "./retention-sweep";
import { TopologyStore } from "./topology-store";

/**
 * `fenced` when the holder can no longer show that it holds the delivery, and
 * the holder then did nothing.
 */
export type Hold = "held" | "fenced";

/** Where a competing subscription read a delivery: its topic, or its redrive route, which only that subscription reads. */
export type DeliveryRoute = "topic" | "redrive";

export interface DeliveredMessage {
	readonly invalidFrame?: {
		readonly cause: Error;
	};
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	/** When the broker stored the message, in server time. */
	readonly storedAtMs: number;
	readonly instanceId?: string;
	/**
	 * Stores the dead letter and settles the delivery, both or neither. Rejects
	 * when it did neither, and the delivery then stays pending. An adapter that
	 * repeats a settlement nobody confirmed stops once `signal` aborts, which it
	 * does when the subscription ends or the stop's cutoff passes.
	 */
	park(
		destination: ParkingAddress,
		frame: Bytes,
		signal: AbortSignal,
	): Promise<Hold>;
	/**
	 * Settles the delivery even when it is fenced. Rejects when the broker did
	 * not confirm it within a bound of the adapter's own, and flume then calls
	 * it again. Flume calls it once the handler has finished, so a consumer may
	 * read the next delivery into the slot before this settles, as long as the
	 * deliveries that wait for it stay bounded.
	 */
	ack(): Promise<void>;
	nack(delayMs?: number): Promise<Hold>;
	/**
	 * Keeps the delivery held for another lease. Rejects when the broker did
	 * not take the extension, and the delivery then keeps the lease it had.
	 */
	extend(): Promise<Hold>;
}

export interface RunningConsumer {
	readonly lifetime: ConsumerObservation;
	stop(): Promise<void>;
}

export interface PreparedConsumer extends RunningConsumer {
	activate(): Promise<void>;
}

/** The recorded terms a consumer holds a subscription's deliveries under. */
export interface ConsumerTerms {
	/**
	 * The lease the broker enforces on the position where it enforces one, and
	 * the record entry's otherwise. A periodic re-read can change it while the
	 * consumer runs, so a consumer reads it at each use.
	 */
	readonly leaseMs: number;
	/**
	 * Whether the topic's recorded strategy removes a message once every
	 * subscription acknowledged it, `untilAcknowledged`. A topic's strategy
	 * never changes, so neither does this.
	 */
	readonly removesAcknowledged: boolean;
}

export interface Consumer {
	/**
	 * Rejects with the signal's reason once it aborts, with nothing left open.
	 * A delivery whose `deliver` rejects stays unsettled, so the broker
	 * delivers it again once its lease ends, and the consumer keeps reading.
	 */
	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer>;
}

/** The memory a broker's server holds and the most it may hold, `"unbounded"` when the server sets no most. */
export interface MemoryUse {
	readonly usedBytes: number;
	readonly maxBytes: number | "unbounded";
}

export interface Broker extends Publisher, Consumer {
	readonly connected: boolean;
	/** The memory use the broker last read, on a broker whose server reports it. */
	readonly memory?: MemoryUse;
	readonly topology: TopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	/**
	 * Rejects with the signal's reason once it aborts, and with
	 * `BrokerClosedError` once a `close()` overtakes it. `close()` releases
	 * whatever it opened. A connect after a close opens the broker again and
	 * reports to the broker's probe as a first connect does, with no outage.
	 */
	connect(signal: AbortSignal): Promise<void>;
	/**
	 * Resolves once every connection the broker opened has closed. Once the
	 * signal aborts it ends what is still closing and rejects with
	 * `CloseIncompleteError` naming it, with the signal's reason as the cause.
	 */
	close(signal: AbortSignal): Promise<void>;
}

/** Called once, by the Flume's constructor, for the broker that serves it. */
export type BrokerFactory = (instance: FlumeInstance) => Broker;
