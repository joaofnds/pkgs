import { Random, reconnectDelayMs } from "@joaofnds/flume";
import {
	AuthorizationError,
	NodeConnectionOptions,
	PermissionViolationError,
	ServerInfo,
	UserAuthenticationExpiredError,
} from "@nats-io/transport-node";
import {
	MaxPayloadTooSmallError,
	MIN_MAX_PAYLOAD_BYTES,
} from "./max-payload-too-small-error";
import { NatsBrokerOptions, TLS_PROTOCOL } from "./nats-broker-options";

export type ConnectionSettings = Pick<
	NatsBrokerOptions,
	"servers" | "authenticator"
>;

/** The driver's own limit is 20 s, spent again on each address of a cluster that no longer answers. */
const DIAL_TIMEOUT_MS = 5_000;
const PING_INTERVAL_MS = 10_000;
const MAX_UNANSWERED_PINGS = 2;

export function connectionOptions(
	options: ConnectionSettings,
	random: Random,
): NodeConnectionOptions {
	return {
		servers: [...options.servers],
		tls: requiresTls(options) ? {} : undefined,
		authenticator: options.authenticator,
		timeout: DIAL_TIMEOUT_MS,
		maxReconnectAttempts: -1,
		ignoreAuthErrorAbort: true,
		reconnectDelayHandler: () => 0,
		reconnectToServer: (servers) => {
			const [server] = servers;
			if (!servers.some((candidate) => candidate.didConnect)) return null;

			return { server, delay: reconnectDelayMs(random, server.reconnects) };
		},
		pingInterval: PING_INTERVAL_MS,
		maxPingOut: MAX_UNANSWERED_PINGS,
	};
}

// The driver drops the protocol of a server URL and encrypts whenever the
// server offers TLS, so only the tls option makes it refuse a server that
// does not.
function requiresTls(options: ConnectionSettings): boolean {
	return options.servers.every(
		(server) => new URL(server).protocol === TLS_PROTOCOL,
	);
}

export function requireMaxPayload(server: ServerInfo | undefined): void {
	if (server !== undefined && server.max_payload < MIN_MAX_PAYLOAD_BYTES)
		throw new MaxPayloadTooSmallError(server.max_payload);
}

/**
 * Whether a first connection failed for a reason another dial cannot fix: the
 * server refused the credentials, denied the JetStream check that follows, or
 * accepts no message as large as flume's largest.
 */
export function isPermanentDialError(cause: unknown): boolean {
	const failure =
		cause instanceof Error && cause.cause instanceof PermissionViolationError
			? cause.cause
			: cause;
	return (
		failure instanceof MaxPayloadTooSmallError ||
		failure instanceof AuthorizationError ||
		failure instanceof UserAuthenticationExpiredError ||
		failure instanceof PermissionViolationError
	);
}
