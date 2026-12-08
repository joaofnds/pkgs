import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { commandAt } from "./redis-command";
import { UnnamedConnectionError } from "./unnamed-connection-error";

interface Connection {
	silenced: boolean;
}

/**
 * Learns the name each Redis connection gives itself with `CLIENT SETNAME`,
 * and makes one named connection half-open on demand: it stays open but passes
 * nothing either way, the way a connection whose network path died looks to
 * both ends. A connection dialled afterwards under the same name forwards.
 */
export class HalfOpenRedisConnections {
	/** The latest connection to take each name, which is the one a client still uses. */
	private readonly named = new Map<string, Connection>();

	filter(): ConnectionFilter {
		const connection: Connection = { silenced: false };
		const requests = new FrameReader(commandAt);
		return {
			request: (chunk) => {
				if (connection.silenced) return Buffer.alloc(0);

				for (const { frame } of requests.read(chunk)) {
					const [command, subcommand, name] = frame.args;
					if (
						command?.toUpperCase() === "CLIENT" &&
						subcommand?.toUpperCase() === "SETNAME" &&
						name !== undefined
					)
						this.named.set(name, connection);
				}
				return chunk;
			},
			reply: (chunk) => (connection.silenced ? Buffer.alloc(0) : chunk),
		};
	}

	/** Silences the connection that holds the first name, in the order names were taken, that `matches` accepts, and returns that name. */
	silence(matches: (name: string) => boolean): string {
		for (const [name, connection] of this.named) {
			if (!matches(name)) continue;

			connection.silenced = true;
			return name;
		}
		throw new UnnamedConnectionError();
	}
}
