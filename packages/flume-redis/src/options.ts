import {
	BroadcastGrant,
	DeliveryAdmission,
	InvalidFlumeConfigurationError,
	ManagedReplacementOptions,
	TopologyManifest,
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
import { RedisTopologyReceipt } from "./redis-registration";

export interface ReclaimOptions {
	readonly interval: number;
	readonly minIdleTime: number;
	/** Deprecated. Pending scans always get a turn while there is free capacity. */
	readonly throughputThreshold: number;
	readonly staggerMs?: number;
}

export type RedisTransportOptions = TransportOptions;

export interface RedisStreamsBrokerOptions {
	readonly admission?: DeliveryAdmission;
	readonly transport?: RedisTransportOptions;
	readonly managedReplacement?: ManagedReplacementOptions;
	readonly redis: RedisClientOptions;
	readonly manifest: TopologyManifest;
	readonly broadcastGrants?: readonly BroadcastGrant[];
	readonly registration: RedisTopologyReceipt;
	readonly consumerName?: string;
	readonly instanceId?: string;
	readonly readTimeout?: number;
	readonly readCount?: number;
	readonly reclaim?: Partial<ReclaimOptions>;
	readonly healthCheckInterval?: number;
}

export interface ResolvedOptions {
	readonly transport: TransportSettings;
	readonly settlement: TransportSettings["settlement"];
	readonly redis: RedisClientOptions;
	readonly generation: string;
	readonly consumerName: string;
	readonly instanceId?: string;
	readonly readTimeout: number;
	readonly readDeadline: number;
	readonly readCount: number;
	readonly reclaim: ReclaimOptions;
	readonly healthCheckInterval: number;
}

const DEFAULT_READ_TIMEOUT = 5000;
const DEFAULT_READ_COUNT = 10;
const MAX_READ_COUNT = 512;
const DEFAULT_RECLAIM: ReclaimOptions = {
	interval: 1000,
	minIdleTime: 30000,
	throughputThreshold: 1000,
};
const MAX_TIMER_MS = 2 ** 31 - 1;
const READ_DEADLINE_GRACE_MS = 5000;

export function resolveOptions(
	options: RedisStreamsBrokerOptions,
): ResolvedOptions {
	const defaultId = crypto.randomUUID();
	const { consumerName = defaultId, instanceId } = options;
	const readTimeout = options.readTimeout ?? DEFAULT_READ_TIMEOUT;
	const readCount = options.readCount ?? DEFAULT_READ_COUNT;
	const reclaim = resolveReclaim(options.reclaim);
	const healthCheckInterval = options.healthCheckInterval ?? 10000;

	if (!(options.manifest instanceof TopologyManifest))
		throw new InvalidFlumeConfigurationError(
			"redis.manifest",
			"a declared TopologyManifest",
		);
	if (options.registration === null || typeof options.registration !== "object")
		throw new InvalidFlumeConfigurationError(
			"redis.registration",
			"the trusted operator receipt",
		);
	const generation = options.manifest.generation;
	validateAddressPart(consumerName, "consumerName");
	if (instanceId !== undefined) validateAddressPart(instanceId, "instanceId");
	requireTimeout("readTimeout", readTimeout);
	requireCount("readCount", readCount);
	requireInterval("healthCheckInterval", healthCheckInterval, MAX_TIMER_MS);
	requireSocketTimeout(options.redis.socket?.socketTimeout, readTimeout);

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
		healthCheckInterval,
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

function requireRate(option: string, value: number): void {
	if (Number.isFinite(value) && value >= 0) return;

	throw new InvalidRateError(option, value);
}

function requireCount(option: string, value: number): void {
	if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_READ_COUNT)
		return;

	throw new InvalidCountError(option, value, MAX_READ_COUNT);
}

export function resolveReclaim(
	input?: Partial<ReclaimOptions>,
): ReclaimOptions {
	const reclaim = { ...DEFAULT_RECLAIM, ...input };
	if (
		!Number.isSafeInteger(reclaim.interval) ||
		reclaim.interval < 250 ||
		reclaim.interval > 5000
	)
		throw new InvalidIntervalError(
			"reclaim.interval",
			reclaim.interval,
			5000,
			250,
		);
	const staggerMs = reclaim.staggerMs ?? Math.min(250, reclaim.interval);
	if (
		!Number.isSafeInteger(staggerMs) ||
		staggerMs < 0 ||
		staggerMs > Math.min(250, reclaim.interval)
	)
		throw new InvalidFlumeConfigurationError(
			"reclaim.staggerMs",
			"0 to min(250, interval) milliseconds",
		);
	if (
		!Number.isSafeInteger(reclaim.minIdleTime) ||
		reclaim.minIdleTime < 15000 ||
		reclaim.minIdleTime > 120000
	)
		throw new InvalidIdleTimeError("reclaim.minIdleTime", reclaim.minIdleTime);
	requireRate("reclaim.throughputThreshold", reclaim.throughputThreshold);
	return { ...reclaim, staggerMs };
}
