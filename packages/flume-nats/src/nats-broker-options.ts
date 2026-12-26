import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import {
	PortContract,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume/adapter";
import { Authenticator } from "@nats-io/transport-node";

import { BrokerProbe } from "./broker-probe";

export interface NatsBrokerOptions {
	/** All `nats:` or all `tls:`, without credentials. */
	readonly servers: readonly string[];
	/**
	 * How many servers keep each event. Use 3 on a cluster and 1 on a single
	 * server.
	 */
	readonly replicas: number;
	/** Called for every connection, so it can return a new token each time. */
	readonly authenticator?: Authenticator | readonly Authenticator[];
	/** Hears what happens to the connections. By default it logs that to the console. */
	readonly probe?: BrokerProbe;
	/**
	 * Stores an event emitted twice with the same id once, within its topic's
	 * `deduplicationWindowMs`.
	 */
	readonly deduplication?: boolean;
}

export interface ObservedNatsBrokerOptions extends NatsBrokerOptions {
	readonly probe: BrokerProbe;
}

const MAX_REPLICAS = 5;

export const TLS_PROTOCOL = "tls:";

const PROBE_PORT: PortContract<BrokerProbe> = {
	name: "BrokerProbe",
	members: {
		connected: "function",
		disconnected: "function",
		reconnected: "function",
		dialFailed: "function",
		authenticatorFailed: "function",
		statusWatchFailed: "function",
		abandonedConnectionFailed: "function",
	},
};

export function validateNatsBrokerOptions(
	options: ObservedNatsBrokerOptions,
): void {
	const {
		servers,
		replicas,
		authenticator,
		probe,
		deduplication,
		...unsupported
	} = options;

	refuseUnsupportedOptions(unsupported);

	if (!isServerList(servers)) {
		throw new InvalidFlumeConfigurationError({
			field: "servers",
			requirement:
				"a non-empty list of URLs of one protocol, nats: or tls:, each naming a host and no credentials, which the authenticator option takes",
		});
	}

	if (!isReplicaCount(replicas)) {
		throw new InvalidFlumeConfigurationError({
			field: "replicas",
			requirement: `an integer from 1 through ${MAX_REPLICAS}`,
		});
	}

	if (authenticator !== undefined && !isAuthenticator(authenticator)) {
		throw new InvalidFlumeConfigurationError({
			field: "authenticator",
			requirement: "a function or a non-empty list of functions",
		});
	}

	validatePort("probe", probe, PROBE_PORT);

	if (deduplication !== undefined && typeof deduplication !== "boolean") {
		throw new InvalidFlumeConfigurationError({
			field: "deduplication",
			requirement: "a boolean",
		});
	}
}

function isServerList(servers: unknown): boolean {
	if (!Array.isArray(servers) || servers.length === 0) return false;

	return ["nats:", TLS_PROTOCOL].some((protocol) =>
		servers.every((server) => isServerUrl(server, protocol)),
	);
}

function isServerUrl(server: unknown, protocol: string): boolean {
	if (typeof server !== "string" || !URL.canParse(server)) return false;

	const url = new URL(server);

	return (
		url.protocol === protocol &&
		url.hostname !== "" &&
		url.username === "" &&
		url.password === ""
	);
}

function isReplicaCount(replicas: unknown): boolean {
	return (
		typeof replicas === "number" &&
		Number.isSafeInteger(replicas) &&
		replicas >= 1 &&
		replicas <= MAX_REPLICAS
	);
}

function isAuthenticator(authenticator: unknown): boolean {
	if (Array.isArray(authenticator)) {
		return (
			authenticator.length > 0 &&
			authenticator.every((entry) => typeof entry === "function")
		);
	}

	return typeof authenticator === "function";
}
