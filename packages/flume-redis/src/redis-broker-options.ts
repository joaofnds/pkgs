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
	/** What an emit waits for before it resolves, the primary's reply unless set. */
	readonly confirm?: RedisConfirmation;
}

/**
 * `"primary"` waits for the primary's reply, `"disk"` for the primary's
 * append-only file to sync the write, and `{ replicas: n }` for n replicas to
 * receive it.
 */
export type RedisConfirmation =
	"primary" | "disk" | { readonly replicas: number };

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
	confirmUnreachable: "optional",
	memoryUnbounded: "optional",
	deliveryIssue: "optional",
	deliveryGap: "optional",
};

export function validateRedisBrokerOptions(options: RedisBrokerOptions): void {
	const {
		url,
		probe,
		deduplication,
		deduplicationConnections,
		confirm,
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
		!(deduplication === true && isPositiveInteger(deduplicationConnections))
	)
		throw new InvalidFlumeConfigurationError({
			field: "deduplicationConnections",
			requirement: "an integer of at least 1, set with deduplication: true",
		});
	if (confirm !== undefined && !isConfirmation(confirm))
		throw new InvalidFlumeConfigurationError({
			field: "confirm",
			requirement:
				'"primary", "disk" or { replicas: n } with n an integer of at least 1',
		});
}

/** The confirmation a broker keeps, a copy no later change to the caller's options reaches. */
export function confirmationSetting(
	confirm: RedisConfirmation | undefined,
): RedisConfirmation {
	if (confirm === undefined) return "primary";
	if (typeof confirm === "string") return confirm;

	return { replicas: confirm.replicas };
}

function isConfirmation(confirm: unknown): boolean {
	if (confirm === "primary" || confirm === "disk") return true;

	return (
		typeof confirm === "object" &&
		confirm !== null &&
		Object.keys(confirm).length === 1 &&
		"replicas" in confirm &&
		isPositiveInteger(confirm.replicas)
	);
}

function isPositiveInteger(count: unknown): boolean {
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
