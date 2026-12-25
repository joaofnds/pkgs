import { FlumeInstance, reconnectDelayMs } from "@joaofnds/flume/adapter";
import {
	Authenticator,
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
import { TLS_PROTOCOL } from "./nats-broker-options";
import { requireSupportedVersion } from "./nats-server-version";
import { UnsupportedNatsServerError } from "./unsupported-nats-server-error";

export interface ConnectionSettings {
	readonly servers: readonly string[];
	readonly authenticators: readonly Authenticator[];
}

const DIAL_TIMEOUT_MS = 5_000;
const PING_INTERVAL_MS = 10_000;
const MAX_UNANSWERED_PINGS = 2;
const LOGIN_TIMED_OUT = "authentication timeout";

export function connectionOptions(
	{ servers, authenticators }: ConnectionSettings,
	{ id, random }: Pick<FlumeInstance, "id" | "random">,
): NodeConnectionOptions {
	return {
		name: `flume:${id}`,
		servers: Array.from(servers),
		tls: requiresTls(servers) ? {} : undefined,
		authenticator: Array.from(authenticators),
		timeout: DIAL_TIMEOUT_MS,
		maxReconnectAttempts: -1,
		ignoreAuthErrorAbort: true,
		noAsyncTraces: true,
		reconnectDelayHandler: () => 0,
		reconnectToServer: (candidates) => {
			const [server] = candidates;

			if (!candidates.some(({ didConnect }) => didConnect)) return null;

			return { server, delay: reconnectDelayMs(random, server.reconnects) };
		},
		pingInterval: PING_INTERVAL_MS,
		maxPingOut: MAX_UNANSWERED_PINGS,
	};
}

function requiresTls(servers: readonly string[]): boolean {
	return servers.every((server) => new URL(server).protocol === TLS_PROTOCOL);
}

export function requireSupportedServer(server: ServerInfo | undefined): void {
	if (server === undefined) return;

	requireSupportedVersion(server.version);

	if (server.max_payload < MIN_MAX_PAYLOAD_BYTES) {
		throw new MaxPayloadTooSmallError(server.max_payload);
	}
}

export function isPermanentDialError(cause: unknown): boolean {
	const failure =
		cause instanceof Error && cause.cause instanceof PermissionViolationError
			? cause.cause
			: cause;
	return (
		failure instanceof MaxPayloadTooSmallError ||
		failure instanceof UnsupportedNatsServerError ||
		isRefusedLogin(failure) ||
		failure instanceof UserAuthenticationExpiredError ||
		failure instanceof PermissionViolationError
	);
}

function isRefusedLogin(failure: unknown): boolean {
	return (
		failure instanceof AuthorizationError &&
		!failure.message.toLowerCase().includes(LOGIN_TIMED_OUT)
	);
}
