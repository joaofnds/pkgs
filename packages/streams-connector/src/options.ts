import { EventEmitter2 } from "@nestjs/event-emitter";
import { RedisClientOptions } from "redis";
import {
	Options,
	ReceivableEvent,
	ReclaimOptions,
	SendableEvent,
	StreamOptions,
} from "./types";

export class StreamsConnectorOptions {
	private readonly COMMAND_TIMEOUT_MS = 5000;
	private readonly PING_INTERVAL_MS = 5000;
	// one timer runs for the sum of two, and Node ends one over 2 ** 31 - 1 ms at once
	private readonly LONGEST_DURATION_MS = 2 ** 30 - 1;
	readonly redis: RedisClientOptions;
	readonly stream: StreamOptions;
	readonly reclaim: ReclaimOptions;
	private readonly receiveEvents: ReceivableEvent[];
	readonly sendEvents: SendableEvent[];
	readonly eventEmitter: EventEmitter2;

	constructor({
		redis,
		stream,
		reclaim,
		receiveEvents,
		sendEvents,
		eventEmitter,
	}: Options) {
		this.redis = redis;
		this.stream = stream;
		this.reclaim = reclaim;
		this.receiveEvents = receiveEvents;
		this.sendEvents = sendEvents;
		this.eventEmitter = eventEmitter;

		this.requireFromOneTo(this.LONGEST_DURATION_MS, {
			"stream.readTimeout": stream.readTimeout,
			"reclaim.interval": reclaim.interval,
			"redis.commandOptions.timeout": this.commandTimeout,
		});
		this.requireFromOneTo(Number.MAX_SAFE_INTEGER, {
			"reclaim.count": reclaim.count,
		});
	}

	get commandTimeout() {
		return this.redis.commandOptions?.timeout ?? this.COMMAND_TIMEOUT_MS;
	}

	get pingInterval() {
		return this.redis.pingInterval ?? this.PING_INTERVAL_MS;
	}

	get streams() {
		return this.receiveEvents.map((e) => e.name);
	}

	eventFor(stream: string) {
		return this.receiveEvents.find((e) => e.name === stream);
	}

	private requireFromOneTo(limit: number, settings: Record<string, number>) {
		for (const [name, value] of Object.entries(settings)) {
			if (Number.isInteger(value) && value >= 1 && value <= limit) continue;

			throw new RangeError(
				`${name} must be a whole number from 1 to ${limit}, got ${value}`,
			);
		}
	}
}
