import {
	ErrorReply,
	MultiErrorReply,
	RESP_TYPES,
	TypeMapping,
	WatchError,
} from "redis";
import { type RedisAdminClient } from "./redis-admin-session";
import { RedisCommandRefused } from "./redis-command-refused";
import { Timer } from "./timer";

export type DedicatedClient = RedisAdminClient & {
	destroy(): void;
	sendCommand(
		args: string[],
		options?: { typeMapping?: TypeMapping },
	): Promise<unknown>;
};

const BINARY = { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer } };

const connections = new WeakMap<DedicatedClient, RedisParkingAdminConnection>();

export class RedisParkingAdminConnection implements RedisAdminClient {
	private retired = false;

	static bind(client: DedicatedClient, timer: Timer) {
		if (typeof client.destroy !== "function")
			throw new RedisCommandRefused(
				"Parking administration requires a dedicated, destroyable Redis client",
			);
		let connection = connections.get(client);
		if (!connection) {
			connection = new RedisParkingAdminConnection(client, timer);
			connections.set(client, connection);
		}
		return connection;
	}

	private constructor(
		private readonly native: DedicatedClient,
		private readonly timer: Timer,
	) {}

	private async command<T>(work: () => Promise<T>): Promise<T> {
		if (this.retired)
			throw new RedisCommandRefused(
				"Parking administration connection retired",
			);
		const expired = Promise.withResolvers<never>();
		const disarm = this.timer.after(10000, () =>
			expired.reject(
				new RedisCommandRefused(
					"Parking administration command deadline elapsed",
				),
			),
		);
		try {
			return await Promise.race([work(), expired.promise]);
		} catch (cause) {
			if (!(
				cause instanceof ErrorReply ||
				cause instanceof WatchError ||
				cause instanceof MultiErrorReply
			)) {
				this.retired = true;
				try {
					this.native.destroy();
				} catch {
					/* A closed socket is already retired. */
				}
			}
			throw cause;
		} finally {
			disarm();
		}
	}
	sendCommand(args: string[]) {
		return this.command(() => this.native.sendCommand(args));
	}
	sendBinary(args: string[]) {
		return this.command(() => this.native.sendCommand(args, BINARY));
	}
	watch(keys: string[]) {
		return this.command(() => this.native.watch(keys));
	}
	unwatch() {
		if (this.retired) return Promise.resolve(undefined);
		return this.command(() => this.native.unwatch());
	}
	multi() {
		const multi = this.native.multi();
		return {
			addCommand: (args: string[]) => multi.addCommand(args),
			exec: () => this.command(() => multi.exec()),
		};
	}
}
