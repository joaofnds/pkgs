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

export type DeliveryRoute = "topic" | "redrive";

export interface DeliveredMessage {
	/** Set when the stored message does not have the shape the adapter writes. `body` then holds its bytes as they were stored, and flume parks them. */
	readonly invalidFrame?: {
		readonly cause: Error;
	};
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	/** Together with `storedAtServerMs`, names the stored message and stays the same on each redelivery, so flume can tell one whose handler still runs. */
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;
	readonly instanceId?: string;
	/**
	 * Stores the dead letter in the subscription's parking, then settles the
	 * delivery. A rejection leaves the delivery pending, and the dead letter
	 * may be stored already, so parking the same delivery again within the
	 * adapter's own deduplication window stores no second one. An adapter that
	 * repeats a settlement nobody confirmed stops once `signal` aborts, which
	 * it does when the subscription ends or the stop's cutoff passes.
	 */
	park(frame: Bytes, signal: AbortSignal): Promise<Hold>;
	/**
	 * Settles the delivery even when it is fenced. Rejects when the broker did
	 * not confirm it within a bound of the adapter's own, and flume then calls
	 * it again. Flume calls it once the handler has finished, so a consumer may
	 * read the next delivery into the slot before this settles, as long as the
	 * deliveries that wait for it stay bounded.
	 */
	ack(): Promise<void>;
	/**
	 * Hands the delivery back unsettled, so the broker delivers it again with a
	 * higher count once `delayMs` has passed. A rejection leaves the delivery
	 * pending, and the broker delivers it again once its lease ends.
	 */
	nack(delayMs: number): Promise<Hold>;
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

/** At most twice as many deliveries as slots wait for the broker to confirm them. */
export interface DeliverySlots {
	readonly free: number;
	/** Resolves once at least one slot is free. */
	freed(): Promise<void>;
	/** Resolves once every delivery run in them has settled. */
	settled(): Promise<void>;
	/** Holds a slot until the delivery is acknowledged or `deliver` ends. */
	run(
		msg: DeliveredMessage,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): void;
}

export interface ConsumerTerms {
	/**
	 * A consumer reads no more deliveries than are free. When a lost broadcast
	 * position is created again its new consumer gets the same slots, since
	 * handlers of the lost one can still run in them.
	 */
	readonly slots: DeliverySlots;
	/**
	 * The lease the broker enforces on the position where it enforces one, and
	 * the record entry's otherwise. A periodic re-read can change it while the
	 * consumer runs, so a consumer reads it at each use.
	 */
	readonly leaseMs: number;
	/** A topic's strategy never changes, so neither does this. */
	readonly removesAcknowledged: boolean;
}

export interface Consumer {
	/**
	 * Rejects with the signal's reason once it aborts, and with
	 * TopologyReadRefusedError with reason permission when it learns that the
	 * broker denies these credentials what the consumer needs, with nothing
	 * left open either way. A consumer that learns it only once it reads ends
	 * with reason permission instead. A delivery whose `deliver` rejects stays
	 * unsettled, so the broker delivers it again once its lease ends, and the
	 * consumer keeps reading.
	 */
	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer>;
}

export interface MemoryUse {
	readonly usedBytes: number;
	readonly maxBytes: number | "unbounded";
}

export interface Broker extends Publisher, Consumer {
	readonly connected: boolean;
	/** Why the last dial of a connection still down failed, `undefined` while none has or the client does not say. */
	readonly dialFailure: unknown;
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

export type BrokerFactory = (instance: FlumeInstance) => Broker;
