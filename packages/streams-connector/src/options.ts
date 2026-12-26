import { inspect } from "node:util";

import { EventEmitter2 } from "@nestjs/event-emitter";
import { RedisClientOptions } from "redis";

import {
	ReceivableEvent,
	ReclaimOptions,
	SendableEvent,
	StreamOptions,
	StreamsConnectorSettings,
} from "./settings";

export class StreamsConnectorOptions {
	private readonly COMMAND_TIMEOUT_MS = 5000;
	private readonly PING_INTERVAL_MS = 5000;
	// the stop adds five seconds to `readTimeout`, and Node ends a timer over 2 ** 31 - 1 ms at once
	private readonly LONGEST_DURATION_MS = 2 ** 30 - 1;
	readonly redis: RedisClientOptions;
	readonly stream: StreamOptions;
	readonly reclaim: ReclaimOptions;
	private readonly receiveEvents: readonly ReceivableEvent[];
	readonly sendEvents: readonly SendableEvent[];
	readonly eventEmitter: EventEmitter2;

	constructor({
		redis,
		stream,
		reclaim,
		receiveEvents,
		sendEvents,
		eventEmitter,
	}: StreamsConnectorSettings) {
		this.redis = redis;
		this.stream = stream;
		this.reclaim = reclaim;
		this.receiveEvents = receiveEvents;
		this.sendEvents = sendEvents;
		this.eventEmitter = eventEmitter;

		this.requireWholeNumbers(
			{ from: 1, to: this.LONGEST_DURATION_MS },
			{
				"stream.readTimeout": stream.readTimeout,
				"reclaim.interval": reclaim.interval,
				"redis.commandOptions.timeout": this.commandTimeout,
			},
		);
		this.requireWholeNumbers(
			{ from: 0, to: this.LONGEST_DURATION_MS },
			{
				"redis.pingInterval": this.pingInterval,
				"reclaim.minIdleTime": reclaim.minIdleTime,
			},
		);
		this.requireWholeNumbers(
			{ from: 1, to: Number.MAX_SAFE_INTEGER },
			{
				"stream.maxLen": stream.maxLen,
				"stream.deadMaxLen": stream.deadMaxLen,
				"reclaim.count": reclaim.count,
			},
		);
		this.requireNumbersAboveZero({
			"reclaim.maxDeliveries": reclaim.maxDeliveries,
			"reclaim.throughputThreshold": reclaim.throughputThreshold,
		});
		this.requireUnset({
			"redis.commandOptions.typeMapping": redis.commandOptions?.typeMapping,
			"redis.commandsQueueMaxLength": redis.commandsQueueMaxLength,
			"redis.keyPrefix": redis.keyPrefix,
		});
		this.requireOneDirection();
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
		const event = this.receiveEvents.find((e) => e.name === stream);
		if (!event) throw new Error(`${stream} is not in receiveEvents`);

		return event;
	}

	private requireUnset(settings: Record<string, unknown>) {
		for (const [name, value] of Object.entries(settings)) {
			if (value === undefined) continue;

			throw new Error(
				`${name} must not be set, because the connector does not work with it, got ${inspect(value)}`,
			);
		}
	}

	private requireOneDirection() {
		for (const event of this.sendEvents) {
			if (!this.streams.includes(event.name)) continue;

			throw new Error(
				`${event.name} is in both sendEvents and receiveEvents, so the app would send each event again without end`,
			);
		}
	}

	private requireNumbersAboveZero(settings: Record<string, unknown>) {
		for (const [name, value] of Object.entries(settings)) {
			if (typeof value === "number" && value > 0) continue;

			throw new RangeError(
				`${name} must be a number above zero, got ${inspect(value)}`,
			);
		}
	}

	private requireWholeNumbers(
		range: { from: number; to: number },
		settings: Record<string, number>,
	) {
		for (const [name, value] of Object.entries(settings)) {
			const isInRange = value >= range.from && value <= range.to;
			if (Number.isInteger(value) && isInRange) continue;

			throw new RangeError(
				`${name} must be a whole number from ${range.from} to ${range.to}, got ${inspect(value)}`,
			);
		}
	}
}
