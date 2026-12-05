import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";
import { ConsumerObservation } from "./consumer-observation";
import { ConsumerRollbackFailedError } from "./consumer-rollback-failed-error";
import { DeliveryExecution } from "./delivery-execution";
import { FlumeInstance } from "./flume-instance";
import { Publisher } from "./publisher";
import { TopologyStore } from "./topology-store";

/**
 * `fenced` when the holder can no longer show that it holds the delivery,
 * since another instance may have claimed it, and the holder then did nothing.
 */
export type Hold = "held" | "fenced";

export interface DeliveredMessage {
	/** Native idle-based brokers retain the delivery when it is negatively acknowledged. */
	readonly retrySchedule?: "native-idle" | "delayed-nack";
	readonly execution?: DeliveryExecution;
	readonly provenance?: {
		readonly position: string;
	};
	readonly invalidFrame?: {
		readonly format: "redis-fields" | "native-body";
		readonly cause: Error;
	};
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly instanceId?: string;
	/** Confirm parking through the original delivery session before settling it. */
	park(destination: ParkingAddress, frame: Bytes): Promise<Hold>;
	/** Settles the delivery even when it is fenced, since its work is done. */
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

/**
 * The lease that governs a subscription's deliveries: the one the broker
 * enforces on the position where it enforces one, and the record entry's
 * otherwise. A periodic re-read can change it while the consumer runs, so a
 * consumer reads `leaseMs` at each use.
 */
export interface SubscriptionLease {
	readonly leaseMs: number;
}

export interface Consumer {
	/**
	 * Rejects with the signal's reason once it aborts, with nothing left open.
	 * A delivery whose `deliver` rejects stays unsettled, so the broker
	 * delivers it again once its lease ends, and the consumer keeps reading.
	 */
	prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer>;
}

export interface Broker extends Publisher, Consumer {
	readonly connected: boolean;
	readonly topology: TopologyStore;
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
	/**
	 * Holds each delivery for the subscription's own lease. A delivery whose
	 * `deliver` rejects stays unsettled, so the broker delivers it again once
	 * its lease ends, and the consumer keeps reading.
	 */
	consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer>;
}

/** Called once, by the Flume's constructor, for the broker that serves it. */
export type BrokerFactory = (instance: FlumeInstance) => Broker;

export async function activateConsumer(
	prepared: PreparedConsumer,
): Promise<RunningConsumer> {
	try {
		await prepared.activate();
		return prepared;
	} catch (cause) {
		try {
			await prepared.stop();
		} catch (cleanup) {
			throw new ConsumerRollbackFailedError({
				failure: cause,
				rollback: cleanup,
			});
		}
		throw cause;
	}
}
