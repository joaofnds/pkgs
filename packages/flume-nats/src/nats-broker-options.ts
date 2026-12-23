import {
	InvalidFlumeConfigurationError,
	PortContract,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume";
import { Authenticator } from "@nats-io/transport-node";
import { BrokerProbe } from "./broker-probe";

export interface NatsBrokerOptions {
	readonly servers: readonly string[];
	readonly replicas: number;
	readonly authenticator?: Authenticator | readonly Authenticator[];
	readonly probe?: BrokerProbe;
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

export function validateNatsBrokerOptions(options: NatsBrokerOptions): void {
	const {
		servers,
		replicas,
		authenticator,
		probe,
		deduplication,
		...unsupported
	} = options;

	refuseUnsupportedOptions(unsupported);

	if (!isServerList(servers))
		throw new InvalidFlumeConfigurationError({
			field: "servers",
			requirement:
				"a non-empty list of URLs of one protocol, nats: or tls:, each naming a host and no credentials, which the authenticator option takes",
		});

	if (!isReplicaCount(replicas))
		throw new InvalidFlumeConfigurationError({
			field: "replicas",
			requirement: `an integer from 1 through ${MAX_REPLICAS}`,
		});

	if (authenticator !== undefined && !isAuthenticator(authenticator))
		throw new InvalidFlumeConfigurationError({
			field: "authenticator",
			requirement: "a function or a non-empty list of functions",
		});

	if (probe !== undefined) validatePort("probe", probe, PROBE_PORT);

	if (deduplication !== undefined && typeof deduplication !== "boolean")
		throw new InvalidFlumeConfigurationError({
			field: "deduplication",
			requirement: "a boolean",
		});
}

function isServerList(servers: unknown): boolean {
	if (!Array.isArray(servers) || servers.length === 0) return false;

	const protocols = new Set(servers.map(protocolOf));

	return (
		protocols.size === 1 &&
		(protocols.has("nats:") || protocols.has(TLS_PROTOCOL))
	);
}

function protocolOf(server: unknown): string | undefined {
	if (typeof server !== "string" || !URL.canParse(server)) return undefined;

	const { protocol, hostname, username, password } = new URL(server);
	if (hostname === "" || username !== "" || password !== "") return undefined;

	return protocol;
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
	if (Array.isArray(authenticator))
		return (
			authenticator.length > 0 &&
			authenticator.every((entry) => typeof entry === "function")
		);

	return typeof authenticator === "function";
}
