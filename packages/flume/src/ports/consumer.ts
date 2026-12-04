import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";
import { ConsumerObservation } from "./consumer-lifetime";
import { ConsumerRollbackFailedError } from "./consumer-rollback-failed-error";
import { Declaration } from "./declaration";
import { DeliveryExecution } from "./delivery-execution";
import { FlumeInstance } from "./flume-instance";
import { Publisher } from "./publisher";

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
	park(destination: ParkingAddress, frame: Bytes): Promise<void>;
	ack(): Promise<void>;
	nack(delayMs?: number): Promise<void>;
}

export interface RunningConsumer {
	readonly lifetime: ConsumerObservation;
	stop(): Promise<void>;
}

export interface PreparedConsumer extends RunningConsumer {
	activate(): Promise<void>;
}

export interface Consumer {
	readonly lifetime?: ConsumerObservation;
	prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer>;
}

export interface Broker extends Publisher, Consumer {
	readonly lifetime: ConsumerObservation;
	connect(): Promise<void>;
	/** Creates what is missing, and writes each missing record entry create-if-absent. */
	declare(declaration: Declaration): Promise<void>;
	close(): Promise<void>;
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
