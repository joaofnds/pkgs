import {
	InvalidFlumeConfigurationError,
	PortContract,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume";
import { RedisClient } from "redis";
import { BrokerProbe } from "./broker-probe";

export interface RedisBrokerOptions {
	readonly url: string;
	readonly probe?: BrokerProbe;
	readonly deduplication?: boolean;
	readonly deduplicationConnections?: number;
	readonly confirm?: RedisConfirmation;
}

export interface ObservedRedisBrokerOptions extends RedisBrokerOptions {
	readonly probe: BrokerProbe;
}

export type RedisConfirmation =
	"primary" | "disk" | { readonly replicas: number };

export const DEFAULT_DEDUPLICATION_CONNECTIONS = 16;

const PROBE_PORT: PortContract<BrokerProbe> = {
	name: "BrokerProbe",
	members: {
		connected: "function",
		disconnected: "function",
		reconnected: "function",
		dialFailed: "function",
		nodeSizeUnknown: "function",
		confirmUnreachable: "function",
		memoryUnbounded: "function",
		memoryUnknown: "function",
	},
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

	if (probe !== undefined) validatePort("probe", probe, PROBE_PORT);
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

/** A copy, so no later change to the caller's options reaches the broker. */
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
