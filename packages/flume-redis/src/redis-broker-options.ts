import {
	InvalidFlumeConfigurationError,
	PortMembers,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume";
import { RedisClient } from "redis";
import { BrokerProbe } from "./broker-probe";

export interface RedisBrokerOptions {
	readonly url: string;
	readonly probe?: BrokerProbe;
	/** Stores an event emitted again inside its topic's deduplication window once. */
	readonly deduplication?: boolean;
	/** How many deduplicated emits run at once, each on its own connection. */
	readonly deduplicationConnections?: number;
}

export const DEFAULT_DEDUPLICATION_CONNECTIONS = 16;

const PROBE_MEMBERS: PortMembers<BrokerProbe> = {
	connected: "required",
	disconnected: "required",
	reconnected: "required",
	connectionAbandoned: "required",
	reclaimed: "required",
	reclaimFailed: "required",
	healthCheckFailed: "required",
	consumerStalled: "required",
	consumerStopped: "required",
	parkingIncident: "optional",
	policyFailed: "optional",
	nodeSizeUnknown: "optional",
	deliveryIssue: "optional",
	deliveryGap: "optional",
};

export function validateRedisBrokerOptions(options: RedisBrokerOptions): void {
	const {
		url,
		probe,
		deduplication,
		deduplicationConnections,
		...unsupported
	} = options;
	refuseUnsupportedOptions(unsupported);
	if (!isRedisUrl(url))
		throw new InvalidFlumeConfigurationError({
			field: "url",
			requirement: "a redis:, rediss: or unix: URL",
		});
	if (probe !== undefined)
		validatePort("probe", "BrokerProbe", probe, PROBE_MEMBERS);
	if (deduplication !== undefined && typeof deduplication !== "boolean")
		throw new InvalidFlumeConfigurationError({
			field: "deduplication",
			requirement: "a boolean",
		});
	if (
		deduplicationConnections !== undefined &&
		!(deduplication === true && isConnectionCount(deduplicationConnections))
	)
		throw new InvalidFlumeConfigurationError({
			field: "deduplicationConnections",
			requirement: "an integer of at least 1, set with deduplication: true",
		});
}

function isConnectionCount(count: unknown): boolean {
	return typeof count === "number" && Number.isSafeInteger(count) && count >= 1;
}

function isRedisUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;

	try {
		RedisClient.parseURL(url);
		return true;
	} catch {
		return false;
	}
}
