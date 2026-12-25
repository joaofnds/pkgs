import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { maybeCommandAt } from "./redis-command";
import { UnnamedConnectionError } from "./unnamed-connection-error";

interface Connection {
	silenced: boolean;
}

export class HalfOpenRedisConnections {
	private readonly named = new Map<string, Connection>();

	filter(): ConnectionFilter {
		const connection: Connection = { silenced: false };
		const requests = new FrameReader(maybeCommandAt);

		return {
			request: (chunk) => {
				if (connection.silenced) return Buffer.alloc(0);

				for (const request of requests.read(chunk)) {
					const [command, subcommand, name] = request.frame.args;
					if (
						command?.toUpperCase() === "CLIENT" &&
						subcommand?.toUpperCase() === "SETNAME" &&
						name !== undefined
					) {
						this.named.set(name, connection);
					}
				}

				return chunk;
			},
			reply: (chunk) => (connection.silenced ? Buffer.alloc(0) : chunk),
		};
	}

	silence(matches: (name: string) => boolean): string {
		for (const [name, connection] of this.named) {
			if (!matches(name)) continue;

			connection.silenced = true;

			return name;
		}

		throw new UnnamedConnectionError();
	}
}
