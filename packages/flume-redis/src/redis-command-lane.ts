import { DeliveryAdmissionError } from "@joaofnds/flume";
import {
	AbortError,
	ClientClosedError,
	ClientOfflineError,
	CommandTimeoutDuringMaintenanceError,
	ErrorReply,
	RedisClientOptions,
	TimeoutError,
} from "redis";
import { createWriteClient, WriteClient, whileOpening } from "./clients";
import { RedisCommandRefused } from "./redis-command-refused";
import { RedisHandle } from "./redis-handle";
import { RedisHandles } from "./redis-handles";
import { RedisTopologyClient } from "./redis-registration";
import { RedisSocketRegistration } from "./redis-socket-registration";
import { RedisSockets } from "./redis-sockets";
import { Timer } from "./timer";

const EMPTY_WRITE = Buffer.alloc(0);

function refusedBeforeWrite(cause: unknown): boolean {
	if (
		cause instanceof RedisCommandRefused ||
		cause instanceof ClientClosedError ||
		cause instanceof ClientOfflineError ||
		cause instanceof AbortError
	)
		return true;

	// The command timeout listener exists only on the SDK's unwritten queue.
	// A socket timeout during maintenance is a different TimeoutError subclass.
	if (
		cause instanceof Error &&
		(cause.constructor === TimeoutError ||
			cause instanceof CommandTimeoutDuringMaintenanceError)
	)
		return true;

	return (
		cause instanceof Error &&
		cause.constructor === Error &&
		cause.message === "The queue is full"
	);
}

export class RedisCommandLane {
	readonly client: WriteClient;
	readonly sockets: RedisSockets;
	readonly registration: RedisSocketRegistration;
	private readonly pending = new Map<AbortController, Promise<void>>();

	constructor(
		options: RedisClientOptions,
		private readonly maxCount: number,
		private readonly timeoutMs: number,
		inspect: (client: RedisTopologyClient) => Promise<unknown>,
		private readonly timer: Timer,
		private readonly handle: RedisHandle = new RedisHandles(timer).reserve(),
	) {
		this.sockets = handle.sockets();
		this.client = createWriteClient(this.sockets.options(options));
		this.sockets.watch(this.client);
		this.registration = new RedisSocketRegistration(
			this.client,
			this.sockets,
			inspect,
		);
	}

	open(signal: AbortSignal): Promise<void> {
		const abortDial = () =>
			this.sockets.current()?.socket.destroy(signal.reason);
		signal.addEventListener("abort", abortDial, { once: true });
		return this.sockets
			.run(() =>
				whileOpening(
					this.client,
					signal,
					() => this.registration.verify(signal),
					() => this.sockets.revoke(),
				),
			)
			.finally(() => signal.removeEventListener("abort", abortDial));
	}

	async close(): Promise<void> {
		for (const command of this.pending.keys()) command.abort();
		await Promise.all([
			this.sockets.close(),
			this.handle.stop(),
			...this.pending.values(),
		]);
	}

	run<T>(command: (writer: WriteClient) => Promise<T>): Promise<T> {
		return this.execute(performance.now() + this.timeoutMs, command);
	}

	execute<T>(
		deadline: number,
		command: (writer: WriteClient) => Promise<T>,
		release: () => void = () => {},
	): Promise<T> {
		const physical = this.registration.current();
		const remaining = Math.ceil(deadline - performance.now());
		if (
			!physical ||
			!this.client.isReady ||
			physical.socket.destroyed ||
			this.pending.size >= this.maxCount ||
			remaining <= 0
		) {
			release();
			return Promise.reject(
				new RedisCommandRefused("Redis command was refused before submission"),
			);
		}

		const retirement = Promise.withResolvers<void>();
		const result = Promise.withResolvers<T>();
		const abort = new AbortController();
		this.pending.set(abort, retirement.promise);
		const expired = new Error("Redis command deadline elapsed");
		const expire = () => {
			// Unwritten commands are still abortable. Once encoded for the socket,
			// node-redis detaches the signal, so only that socket can retire them.
			abort.abort();
			this.sockets.run(() => physical.socket.destroy(expired));
			setImmediate(() => result.reject(expired));
		};
		const cancelExpiry = this.timer.after(remaining, expire);
		const finish = () => {
			cancelExpiry();
			this.pending.delete(abort);
			release();
			retirement.resolve();
		};
		const releaseReply = () => {
			if (physical.socket.destroyed) void physical.closed.then(finish);
			else if (physical.socket.writableLength === 0) finish();
			else {
				// Redis can answer an early command while a native write still owns
				// the batch buffer. The zero-byte callback follows those writes.
				physical.socket.write(EMPTY_WRITE, finish);
			}
		};
		const failed = (cause: unknown) => {
			if (refusedBeforeWrite(cause)) {
				finish();
				result.reject(
					new RedisCommandRefused("Redis command did not leave the client", {
						cause,
					}),
				);
			} else if (
				cause instanceof ErrorReply ||
				cause instanceof DeliveryAdmissionError
			) {
				releaseReply();
				result.reject(cause);
			} else {
				cancelExpiry();
				this.sockets.run(() => physical.socket.destroy());
				void physical.closed.then(finish);
				result.reject(cause);
			}
		};
		try {
			const pending = command(this.client.withAbortSignal(abort.signal));
			void pending.then((value) => {
				releaseReply();
				if (performance.now() >= deadline) result.reject(expired);
				else result.resolve(value);
			}, failed);
		} catch (cause) {
			finish();
			result.reject(cause);
		}
		return result.promise;
	}
}
