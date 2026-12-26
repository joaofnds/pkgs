import { EventEmitter2 } from "@nestjs/event-emitter";
import { RedisClientOptions } from "redis";

export interface SendableEvent {
	/** The name it is emitted under, which is also the name of its stream. */
	readonly name: string;
	serialize(eventData: unknown): string;
}

export interface ReceivableEvent {
	/** The name of its stream, which is also the name it is emitted under. */
	readonly name: string;
	deserialize(serializedEvent: string): unknown;
}

export interface StreamOptions {
	/** Every group gets each event, and one instance in a group handles it. */
	readonly group: string;
	/** Names this instance in its group, so no two of them may share it. */
	readonly consumer: string;
	/** How many milliseconds a read waits for an event. A stop can wait as long. */
	readonly readTimeout: number;
	/** About how many events each stream that this app sends keeps. */
	readonly maxLen: number;
	/** About how many events each `dead:` stream keeps. */
	readonly deadMaxLen: number;
}

export interface ReclaimOptions {
	/** Failed events wait while this many events a second or more arrive. */
	readonly throughputThreshold: number;
	/** How many milliseconds to wait between two looks for failed events. */
	readonly interval: number;
	/**
	 * How many milliseconds after its last delivery an unacknowledged event counts as
	 * failed. A handler that takes longer gets its event twice.
	 */
	readonly minIdleTime: number;
	/** How many failed events of each stream one look takes on at most. */
	readonly count: number;
	/** The delivery that makes an event a dead letter, instead of reaching a handler. */
	readonly maxDeliveries: number;
}

export interface StreamsConnectorSettings {
	/** What the `redis` client takes, except for the few settings the guide lists. */
	readonly redis: RedisClientOptions;
	readonly stream: StreamOptions;
	/** When and how often a failed event is delivered again. */
	readonly reclaim: ReclaimOptions;
	/** The events of other apps to emit in this one. */
	readonly receiveEvents: readonly ReceivableEvent[];
	/** The events of this app to send to others. */
	readonly sendEvents: readonly SendableEvent[];
	readonly eventEmitter: EventEmitter2;
}
