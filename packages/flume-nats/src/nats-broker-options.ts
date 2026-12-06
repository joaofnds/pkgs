import {
	InvalidFlumeConfigurationError,
	PortMembers,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume";
import { Authenticator } from "@nats-io/transport-node";
import { BrokerProbe } from "./broker-probe";

export interface NatsBrokerOptions {
	readonly servers: readonly string[];
	readonly replicas: number;
	readonly authenticator?: Authenticator | Authenticator[];
	readonly probe?: BrokerProbe;
	readonly deduplication?: boolean;
}

const MAX_REPLICAS = 5;

/** The protocol of servers the connection requires TLS of. */
export const TLS_PROTOCOL = "tls:";

const PROBE_MEMBERS: PortMembers<BrokerProbe> = {
	connected: "required",
	disconnected: "required",
	reconnected: "required",
	statusWatchFailed: "required",
	abandonedConnectionFailed: "required",
	deliveryFailed: "required",
	consumerStopped: "required",
	consumerStalled: "required",
	consumerDegraded: "required",
	parkingStalled: "optional",
	deliveryGap: "optional",
	policyFailed: "optional",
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
				"a non-empty list of URLs of one protocol, nats: or tls:, each naming a host",
		});
	if (!isReplicaCount(replicas))
		throw new InvalidFlumeConfigurationError({
			field: "replicas",
			requirement: `an integer from 1 through ${MAX_REPLICAS}`,
		});
	if (authenticator !== undefined && !isAuthenticator(authenticator))
		throw new InvalidFlumeConfigurationError({
			field: "authenticator",
			requirement: "a function or a list of functions",
		});
	if (probe !== undefined)
		validatePort("probe", "BrokerProbe", probe, PROBE_MEMBERS);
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

	const url = new URL(server);
	return url.hostname === "" ? undefined : url.protocol;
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
		return authenticator.every((entry) => typeof entry === "function");

	return typeof authenticator === "function";
}
