import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import {
	PortContract,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume/adapter";
import { RedisClient } from "redis";

import { BrokerProbe } from "./broker-probe";

export interface RedisBrokerOptions {
	/** With the user and password in it, percent-encoded. */
	readonly url: string;
	/**
	 * Hears what happens to the connections and the server. By default it logs that
	 * to the console.
	 */
	readonly probe?: BrokerProbe;
	/**
	 * Stores an event emitted twice with the same id once, within its topic's
	 * `deduplicationWindowMs`. Every emit takes about three times as long. `true`
	 * uses 16 connections for it.
	 */
	readonly deduplication?: boolean | { readonly connections: number };
	/**
	 * What an emit waits for. `"primary"`, the default, waits for its reply alone.
	 * `"disk"` waits until its append-only file is synced, and `replicas` until that
	 * many have the event.
	 */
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

export function validateRedisBrokerOptions(
	options: ObservedRedisBrokerOptions,
): void {
	const { url, probe, deduplication, confirm, ...unsupported } = options;

	refuseUnsupportedOptions(unsupported);

	if (!isRedisUrl(url)) {
		throw new InvalidFlumeConfigurationError({
			field: "url",
			requirement:
				"a redis:, rediss: or unix: URL such as redis://user:password@host:6379/0, with the user and password percent-encoded and the database a number",
		});
	}

	validatePort("probe", probe, PROBE_PORT);

	if (deduplication !== undefined && !isDeduplication(deduplication)) {
		throw new InvalidFlumeConfigurationError({
			field: "deduplication",
			requirement:
				"true, false or { connections: n } with n an integer of at least 1",
		});
	}

	if (confirm !== undefined && !isConfirmation(confirm)) {
		throw new InvalidFlumeConfigurationError({
			field: "confirm",
			requirement:
				'"primary", "disk" or { replicas: n } with n an integer of at least 1',
		});
	}
}

export function confirmationSetting(
	confirm: RedisConfirmation | undefined,
): RedisConfirmation {
	if (confirm === undefined) return "primary";

	if (typeof confirm === "string") return confirm;

	return { replicas: confirm.replicas };
}

function isDeduplication(deduplication: unknown): boolean {
	return (
		typeof deduplication === "boolean" ||
		holdsOnlyCount(deduplication, "connections")
	);
}

function isConfirmation(confirm: unknown): boolean {
	return (
		confirm === "primary" ||
		confirm === "disk" ||
		holdsOnlyCount(confirm, "replicas")
	);
}

function holdsOnlyCount(value: unknown, name: string): boolean {
	if (typeof value !== "object" || value === null) return false;

	const settings = new Map<string, unknown>(Object.entries(value));

	return settings.size === 1 && isPositiveInteger(settings.get(name));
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
