import { Random, reconnectDelayMs } from "@joaofnds/flume";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsBrokerOptions } from "./nats-broker-options";

const PING_INTERVAL_MS = 10_000;
const MAX_UNANSWERED_PINGS = 2;

export function connectionOptions(
	options: NatsBrokerOptions,
	random: Random,
): NodeConnectionOptions {
	return {
		servers: [...options.servers],
		authenticator: options.authenticator,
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
