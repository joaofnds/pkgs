import {
	DEFAULT_TOPOLOGY_GENERATION,
	ManagedReplacementOptions,
	TransportOptions,
	TransportSettings,
	validateAddressPart,
} from "@joaofnds/flume";
import { RedisClientOptions } from "redis";
import { InvalidCountError } from "./invalid-count-error";
import { InvalidIdleTimeError } from "./invalid-idle-time-error";
import { InvalidIntervalError } from "./invalid-interval-error";
import { InvalidRateError } from "./invalid-rate-error";
import { InvalidSocketTimeoutError } from "./invalid-socket-timeout-error";
import { InvalidTimeoutError } from "./invalid-timeout-error";
import { redisReconnectOptions } from "./redis-reconnect-options";

export class InvalidBroadcastOptionsError extends Error {
	constructor(heartbeatInterval: number, heartbeatTtl: number) {
		super(
			`broadcast heartbeatTtl (${heartbeatTtl}ms) must be a safe integer greater than heartbeatInterval (${heartbeatInterval}ms)`,
		);
		this.name = "InvalidBroadcastOptionsError";
	}
}

export interface ReclaimOptions {
	readonly interval: number;
	readonly minIdleTime: number;
	readonly throughputThreshold: number;
}

export interface BroadcastOptions {
	readonly heartbeatInterval: number;
	readonly heartbeatTtl: number;
}

export interface ReaperOptions {
	readonly interval: number;
	readonly trim: boolean;
}

export type RedisTransportOptions = TransportOptions;

export interface RedisStreamsBrokerOptions {
	readonly transport?: RedisTransportOptions;
	readonly managedReplacement?: ManagedReplacementOptions;
	readonly redis: RedisClientOptions;
	readonly generation?: string;
	readonly consumerName?: string;
	readonly instanceId?: string;
	readonly readTimeout?: number;
	readonly readCount?: number;
	readonly reclaim?: Partial<ReclaimOptions>;
	readonly broadcast?: Partial<BroadcastOptions>;
	readonly reaper?: Partial<ReaperOptions>;
}

export interface ResolvedOptions {
	readonly transport: TransportSettings;
	readonly settlement: TransportSettings["settlement"];
	readonly redis: RedisClientOptions;
	readonly generation: string;
	readonly consumerName: string;
	readonly instanceId: string;
	readonly readTimeout: number;
	readonly readDeadline: number;
	readonly readCount: number;
	readonly reclaim: ReclaimOptions;
	readonly broadcast: BroadcastOptions;
	readonly reaper: ReaperOptions;
}

const DEFAULT_READ_TIMEOUT = 5000;
const DEFAULT_READ_COUNT = 10;
const MAX_READ_COUNT = 512;
const DEFAULT_RECLAIM: ReclaimOptions = {
	interval: 5000,
	minIdleTime: 30000,
	throughputThreshold: 1000,
};
const DEFAULT_BROADCAST: BroadcastOptions = {
	heartbeatInterval: 10000,
	heartbeatTtl: 30000,
};
const DEFAULT_REAPER: ReaperOptions = {
	interval: 30000,
	trim: false,
};

const MAX_TIMER_MS = 2 ** 31 - 1;
const READ_DEADLINE_GRACE_MS = 5000;

export function resolveOptions(
	options: RedisStreamsBrokerOptions,
): ResolvedOptions {
	const defaultId = crypto.randomUUID();
	const {
		generation = DEFAULT_TOPOLOGY_GENERATION,
		consumerName = defaultId,
		instanceId = defaultId,
	} = options;
	const readTimeout = options.readTimeout ?? DEFAULT_READ_TIMEOUT;
	const readCount = options.readCount ?? DEFAULT_READ_COUNT;
	const reclaim = { ...DEFAULT_RECLAIM, ...options.reclaim };
	const broadcast = { ...DEFAULT_BROADCAST, ...options.broadcast };
	const reaper = { ...DEFAULT_REAPER, ...options.reaper };

	validateAddressPart(generation, "generation");
	validateAddressPart(consumerName, "consumerName");
	validateAddressPart(instanceId, "instanceId");
	requireTimeout("readTimeout", readTimeout);
	requireCount("readCount", readCount);
	requireInterval("reclaim.interval", reclaim.interval);
	requireIdleTime("reclaim.minIdleTime", reclaim.minIdleTime);
	requireRate("reclaim.throughputThreshold", reclaim.throughputThreshold);
	requireInterval("reaper.interval", reaper.interval, MAX_TIMER_MS);
	requireInterval(
		"broadcast.heartbeatInterval",
		broadcast.heartbeatInterval,
		MAX_TIMER_MS,
	);
	requireSocketTimeout(options.redis.socket?.socketTimeout, readTimeout);
	if (
		!Number.isSafeInteger(broadcast.heartbeatTtl) ||
		broadcast.heartbeatTtl <= broadcast.heartbeatInterval
	) {
		throw new InvalidBroadcastOptionsError(
			broadcast.heartbeatInterval,
			broadcast.heartbeatTtl,
		);
	}

	const transport = new TransportSettings(options.transport, "redis.transport");
	return {
		redis: withKeepalive(redisReconnectOptions(options.redis)),
		transport,
		settlement: transport.settlement,
		generation,
		consumerName,
		instanceId,
		readTimeout,
		readDeadline: readTimeout + READ_DEADLINE_GRACE_MS,
		readCount,
		reclaim,
		broadcast,
		reaper,
	};
}

function withKeepalive(redis: RedisClientOptions): RedisClientOptions {
	const socketTimeout = redis.socket?.socketTimeout;
	if (!socketTimeout) return redis;

	return { ...redis, pingInterval: Math.floor(socketTimeout / 2) };
}

function requireSocketTimeout(
	socketTimeout: number | undefined,
	readTimeout: number,
): void {
	if (socketTimeout === undefined || socketTimeout === 0) return;

	if (
		Number.isSafeInteger(socketTimeout) &&
		socketTimeout >= 2 * readTimeout &&
		socketTimeout <= MAX_TIMER_MS
	) {
		return;
	}

	throw new InvalidSocketTimeoutError({ socketTimeout, readTimeout });
}

function requireInterval(
	option: string,
	value: number,
	maximum = Number.MAX_SAFE_INTEGER,
): void {
	if (Number.isSafeInteger(value) && value >= 1 && value <= maximum) return;

	throw new InvalidIntervalError(option, value, maximum);
}

function requireTimeout(option: string, value: number): void {
	const maximum = MAX_TIMER_MS - READ_DEADLINE_GRACE_MS;
	if (Number.isSafeInteger(value) && value >= 1 && value <= maximum) return;

	throw new InvalidTimeoutError(option, value, maximum);
}

function requireIdleTime(option: string, value: number): void {
	if (Number.isSafeInteger(value) && value >= 0) return;

	throw new InvalidIdleTimeError(option, value);
}

function requireRate(option: string, value: number): void {
	if (Number.isFinite(value) && value >= 0) return;

	throw new InvalidRateError(option, value);
}

function requireCount(option: string, value: number): void {
	if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_READ_COUNT)
		return;

	throw new InvalidCountError(option, value, MAX_READ_COUNT);
}
