import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";
import { ConsumerObservation } from "./consumer-lifetime";
import { Publisher } from "./publisher";

export interface DeliveredMessage {
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly instanceId?: string;
	/** Confirm parking through the original delivery session before settling it. */
	park(destination: Topic, frame: Bytes): Promise<void>;
	ack(): Promise<void>;
	nack(): Promise<void>;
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
	consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer>;
}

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
			throw new AggregateError(
				[cause, cleanup],
				"consumer activation and rollback failed",
				{ cause },
			);
		}
		throw cause;
	}
}
