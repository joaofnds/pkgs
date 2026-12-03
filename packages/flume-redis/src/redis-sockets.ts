import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { Socket } from "node:net";
import { RedisClientOptions } from "redis";
import { ReadyDeadlineError } from "./ready-deadline-error";
import { RedisDialLookup } from "./redis-dial-lookup";
import { RedisNativeReconnect } from "./redis-native-reconnect";
import { Timer } from "./timer";

const REDIS_CLIENT_DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const connecting = new AsyncLocalStorage<RedisSockets>();
const connections = channel("net.client.socket");

export interface RedisSocket {
	readonly socket: Socket;
	readonly closed: Promise<void>;
	readonly signal: AbortSignal;
	revoke(): void;
}

// Each tracker belongs to one SDK client, including its native reconnects.
// node-redis 'end' precedes the native stream's close and write-buffer disposal.
export class RedisSockets {
	private readonly active = new Map<Socket, RedisSocket>();
	private latest?: RedisSocket;
	private dns?: RedisDialLookup;
	private awaitingDial = true;
	private stopped = false;
	private observing = false;
	private native?: RedisNativeReconnect;
	private client?: { readonly isReady: boolean };
	private readyWithinMs = REDIS_CLIENT_DEFAULT_CONNECT_TIMEOUT_MS;
	private readonly retirement = Promise.withResolvers<void>();
	private readonly revoked = new Error("Redis socket revoked");

	constructor(
		private readonly timer: Timer,
		private readonly retired?: () => void,
	) {}

	private readonly observe = (value: unknown) => {
		if (
			!this.awaitingDial ||
			connecting.getStore() !== this ||
			!value ||
			typeof value !== "object"
		)
			return;

		if ("socket" in value && value.socket instanceof Socket) {
			this.awaitingDial = false;
			this.capture(value.socket);
		}
	};

	options(redis: RedisClientOptions): RedisClientOptions {
		const supplied = redis.socket;
		this.dns = new RedisDialLookup(
			supplied && "lookup" in supplied ? supplied.lookup : undefined,
		);
		const options = { ...supplied, lookup: this.dns.lookup };
		this.readyWithinMs =
			(supplied && "connectTimeout" in supplied
				? supplied.connectTimeout
				: undefined) ?? REDIS_CLIENT_DEFAULT_CONNECT_TIMEOUT_MS;
		if (!process.versions.bun) return { ...redis, socket: options };

		// Bun's socket does not emit Node's diagnostics event. Its TCP and TLS
		// sockets forward Duplex's construction hook, including on reconnect.
		const owner = this;
		const previous =
			supplied && "construct" in supplied ? supplied.construct : undefined;
		const socket = {
			...options,
			construct(this: Socket, done: (error?: Error | null) => void) {
				owner.capture(this);
				if (typeof previous === "function") previous.call(this, done);
				else done();
			},
		};
		return { ...redis, socket };
	}

	watch(client: ConstructorParameters<typeof RedisNativeReconnect>[0]): void {
		this.client = client;
		this.native = new RedisNativeReconnect(client, () => {
			this.awaitingDial = true;
		});
	}

	run<T>(action: () => T): T {
		if (!this.stopped && !process.versions.bun && !this.observing) {
			connections.subscribe(this.observe);
			this.observing = true;
		}
		return connecting.run(this, action);
	}

	current(): RedisSocket | undefined {
		return this.latest;
	}

	private capture(socket: Socket): void {
		if (this.active.has(socket)) return;

		const barrier = Promise.withResolvers<void>();
		const authority = new AbortController();
		const physical = {
			socket,
			closed: barrier.promise,
			signal: authority.signal,
			revoke: () => authority.abort(this.revoked),
		};
		this.latest?.revoke();
		this.latest = physical;
		this.active.set(socket, physical);
		const cancelDeadline = this.readyDeadline(physical);
		socket.once("close", () => {
			cancelDeadline();
			physical.revoke();
			this.active.delete(socket);
			if (this.latest === physical) this.latest = undefined;
			barrier.resolve();
		});
		if (this.stopped) process.nextTick(() => socket.destroy(this.revoked));
	}

	// node-redis's connectTimeout ends at the dial, so without this a peer that
	// accepts and never answers holds the client unready forever, reconnects
	// included. Destroying the socket hands it back to the SDK's reconnect loop.
	private readyDeadline(physical: RedisSocket): () => void {
		const client = this.client;
		if (!client) return () => {};

		const withinMs = this.readyWithinMs;
		return this.timer.afterUnref(withinMs, () => {
			if (this.latest === physical && !client.isReady)
				physical.socket.destroy(new ReadyDeadlineError(withinMs));
		});
	}

	revoke(): void {
		if (this.stopped) return;
		this.stopped = true;
		void this.retire().then(this.retirement.resolve, this.retirement.reject);
	}

	private async retire(): Promise<void> {
		const dns = this.dns?.close();
		const native = this.native?.stop();
		for (const physical of this.active.values()) {
			physical.revoke();
			physical.socket.destroy(this.revoked);
		}
		await Promise.all([dns, native]);
		await Promise.all([...this.active.values()].map(({ closed }) => closed));
		if (this.observing) {
			connections.unsubscribe(this.observe);
			this.observing = false;
		}
		this.retired?.();
	}

	close(): Promise<void> {
		this.revoke();
		return this.retirement.promise;
	}
}
