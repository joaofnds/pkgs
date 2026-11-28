import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";
import { ConsumerObservation } from "./consumer-lifetime";
import { DeliveryExecution } from "./delivery-execution";
import { Publisher } from "./publisher";

/** The recorded parking decision for one native position and subscription. */
export interface DeliveryDisposition {
	begin(): Promise<"invoke" | "resume-parking" | "settle" | "held">;
	/** Confirm the original recorded parking decision without invoking the handler. */
	resumeParking(): Promise<void>;
}

export interface DeliveredMessage {
	readonly disposition?: DeliveryDisposition;
	readonly replayId?: string;
	/** Native idle-based brokers retain the delivery when it is negatively acknowledged. */
	readonly retrySchedule?: "native-idle" | "delayed-nack";
	readonly execution?: DeliveryExecution;
	readonly provenance?: {
		readonly generation: string;
		readonly position: string;
		readonly route?: "live" | "replay";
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
	park(destination: Topic, frame: Bytes): Promise<void>;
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
	observeConnectionRecovery?(
		decide: (
			cause: unknown,
			reason: "exhausted" | "refused",
		) => "reconnect" | "stop" | undefined,
	): () => void;
	prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
		allowReaderReplacement?: (cause: unknown) => boolean,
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
