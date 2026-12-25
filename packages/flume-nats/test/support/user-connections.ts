import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { brokerUrl } from "../broker-url";
import { asUser } from "./as-user";

const systemClock = new SystemClock();
const CONNECTION_STATE = { open: 0, closed: 1 } as const;

interface ListedConnections {
	readonly data: { readonly connections: readonly { readonly cid: number }[] };
}

export interface ConnectionCounts {
	readonly open: number;
	readonly closed: number;
}

export class UserConnections {
	private constructor(
		private readonly user: string,
		private readonly lastSeenId: number,
	) {}

	static watch(user: string): Promise<UserConnections> {
		return UserConnections.asSystem(async (system) => {
			if (!system.info) throw new Error("the system connection has no info");

			return new UserConnections(user, system.info.client_id);
		});
	}

	open(): Promise<number> {
		return this.count("open");
	}

	closed(): Promise<number> {
		return this.count("closed");
	}

	async counts(): Promise<ConnectionCounts> {
		return { open: await this.open(), closed: await this.closed() };
	}

	untilOneClosed(): Promise<void> {
		return pollUntil(
			`the one connection of ${this.user} closes`,
			async () => {
				const closed = await this.closed();
				const open = await this.open();

				return closed === 1 && open === 0;
			},
			5_000,
			systemClock,
		);
	}

	private count(state: keyof typeof CONNECTION_STATE): Promise<number> {
		return UserConnections.asSystem(async (system) => {
			const reply = await system.request(
				"$SYS.REQ.SERVER.PING.CONNZ",
				JSON.stringify({
					auth: true,
					user: this.user,
					state: CONNECTION_STATE[state],
				}),
			);

			const listed = reply.json<ListedConnections>();
			const later = listed.data.connections.filter(
				({ cid }) => cid > this.lastSeenId,
			);

			return later.length;
		});
	}

	private static async asSystem<T>(
		query: (system: NatsConnection) => Promise<T>,
	): Promise<T> {
		const system = await connect({
			servers: brokerUrl(),
			authenticator: asUser("sys"),
		});
		try {
			return await query(system);
		} finally {
			await system.close();
		}
	}
}
