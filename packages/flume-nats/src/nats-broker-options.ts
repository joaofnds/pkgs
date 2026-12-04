import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { Authenticator } from "@nats-io/transport-node";
import { BrokerProbe } from "./broker-probe";

export interface NatsBrokerOptions {
	readonly servers: readonly string[];
	readonly authenticator?: Authenticator | Authenticator[];
	readonly probe?: BrokerProbe;
}

/** The protocol of servers the connection requires TLS of. */
export const TLS_PROTOCOL = "tls:";

const PROBE_MEMBERS: Record<keyof BrokerProbe, "required" | "optional"> = {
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
	retryFallback: "optional",
};

export function validateNatsBrokerOptions(options: NatsBrokerOptions): void {
	const { servers, authenticator, probe, ...unsupported } = options;
	const [option] = Object.keys(unsupported);
	if (option !== undefined)
		throw new InvalidFlumeConfigurationError({
			field: option,
			requirement: "a supported option",
		});
	if (!isServerList(servers))
		throw new InvalidFlumeConfigurationError({
			field: "servers",
			requirement:
				"a non-empty list of URLs of one protocol, nats: or tls:, each naming a host",
		});
	if (authenticator !== undefined && !isAuthenticator(authenticator))
		throw new InvalidFlumeConfigurationError({
			field: "authenticator",
			requirement: "a function or a list of functions",
		});
	if (probe !== undefined) validateProbe(probe);
}

function validateProbe(probe: BrokerProbe): void {
	if (typeof probe !== "object" || probe === null)
		throw new InvalidFlumeConfigurationError({
			field: "probe",
			requirement: "an object implementing BrokerProbe",
		});
	for (const [member, presence] of Object.entries(PROBE_MEMBERS)) {
		const implementation: unknown = probe[member as keyof BrokerProbe];
		if (typeof implementation === "function") continue;
		if (presence === "optional" && implementation === undefined) continue;

		throw new InvalidFlumeConfigurationError({
			field: `probe.${member}`,
			requirement: `a function, since BrokerProbe declares it ${presence}`,
		});
	}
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

function isAuthenticator(authenticator: unknown): boolean {
	if (Array.isArray(authenticator))
		return authenticator.every((entry) => typeof entry === "function");

	return typeof authenticator === "function";
}
