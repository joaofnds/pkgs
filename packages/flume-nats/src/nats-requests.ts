import { Socket } from "node:net";
import { PublishAdmissionError } from "@joaofnds/flume";
import { NatsConnection } from "@nats-io/nats-core";
import { NatsConnectionImpl } from "@nats-io/transport-node";
import { BrokerNotConnectedError } from "./broker-not-connected-error";
import { socketOf } from "./nats-dial";

const EMPTY = new Uint8Array(0);

class WriteBatch {
	readonly socket;
	readonly written = Promise.withResolvers<void>();
	complete = false;
	constructor(socket: Socket) {
		this.socket = socket;
	}
	release(): void {
		this.complete = true;
		this.written.resolve();
	}
}

interface ProgressFence {
	readonly through: number;
	readonly socket: Socket;
	readonly reply: PromiseWithResolvers<void>;
}

export class NatsRequests {
	private readonly progress = new Set<ProgressFence>();
	private readonly active = new Set<Promise<void>>();
	private batch?: WriteBatch;
	private sequence = 0;
	private controls = 0;
	private readonly client: NatsConnectionImpl;

	constructor(
		nc: NatsConnectionImpl,
		private readonly controlLimit: number,
	) {
		this.client = nc;
	}
	connectedSocket(): Socket {
		const protocol = this.client.protocol;
		const socket = socketOf(this.client);
		if (
			!protocol.connected ||
			!protocol.infoReceived ||
			!socket?.writable ||
			socket.destroyed ||
			this.client.isClosed()
		)
			throw new BrokerNotConnectedError();

		return socket;
	}

	requireConnected(): void {
		this.connectedSocket();
	}

	boundedConnection(
		remainingMs: () => number,
		admit: <T>(start: () => Promise<T>) => Promise<T>,
	): NatsConnection {
		const request: NatsConnection["request"] = (subject, data, options) => {
			const remaining = remainingMs();
			if (remaining <= 0)
				return Promise.reject(new PublishAdmissionError("deadline"));

			return admit(() =>
				this.client.request(subject, data, {
					...options,
					timeout: remaining,
				}),
			);
		};
		return new Proxy(this.client, {
			get(target, key) {
				if (key === "request") return request;

				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	control<T>(start: () => Promise<T>, needsProgress = false): Promise<T> {
		if (this.controls >= this.controlLimit) throw new PublishAdmissionError();

		this.controls++;
		return this.run(
			start,
			() => {
				this.controls--;
			},
			needsProgress,
		);
	}

	run<T>(
		start: () => Promise<T>,
		release: () => void,
		needsProgress = false,
	): Promise<T> {
		let native: Socket;
		try {
			native = this.connectedSocket();
		} catch (cause) {
			release();
			return Promise.reject(cause);
		}
		if (this.batch && this.batch.socket !== native) this.flush();
		const fresh = !this.batch;
		this.batch ??= new WriteBatch(native);
		const batch = this.batch;
		const position = ++this.sequence;
		const retired = Promise.withResolvers<void>();
		this.active.add(retired.promise);
		const finish = () => {
			release();
			this.active.delete(retired.promise);
			retired.resolve();
		};

		// Start synchronously so the SDK schedules its outbound flush before the
		// trailing socket marker. A synchronous throw can still follow a send.
		const result = (async () => start())();
		if (fresh)
			queueMicrotask(() => {
				if (this.batch === batch) this.flush();
			});
		return result.then(
			(value) => {
				// A positive native reply already establishes server progress. Retire
				// inline when Node has also finished, before the caller reuses its slot.
				if (needsProgress)
					void Promise.all([
						batch.written.promise,
						this.proveProgress(batch.socket, position),
					]).then(finish);
				else if (batch.complete) finish();
				else void batch.written.promise.then(finish);
				return value;
			},
			(cause) => {
				void Promise.all([
					batch.written.promise,
					this.proveProgress(batch.socket, position),
				]).then(finish);
				throw cause;
			},
		);
	}

	flush(): void {
		const batch = this.batch;
		if (!batch) return;

		this.batch = undefined;
		const protocol = this.client.protocol;
		const socket = socketOf(this.client);
		// A synchronous close can reach this path before the SDK's scheduled
		// flush. Transfer the pending batch on the original socket first.
		if (
			socket === batch.socket &&
			protocol.outbound.size() > 0 &&
			protocol.connected &&
			!this.client.isClosed()
		)
			void this.proveProgress(batch.socket, this.sequence);
		if (batch.socket.writableLength === 0) batch.release();
		else batch.socket.write(EMPTY, () => batch.release());
	}

	async pullProgress(socket: Socket): Promise<void> {
		const position = ++this.sequence;
		// Concurrent cancellations after the same network turn share a PONG.
		// The session also resolves this fence when it retires the native socket;
		// the Node transport removes socket listeners during shutdown.
		await Promise.resolve();
		await this.proveProgress(socket, position);
	}

	private proveProgress(native: Socket, position: number): Promise<void> {
		for (const pending of this.progress)
			if (pending.socket === native && pending.through >= position)
				return pending.reply.promise;

		const reply = Promise.withResolvers<void>();
		const fence = { through: this.sequence, socket: native, reply };
		this.progress.add(fence);
		void reply.promise.then(() => this.progress.delete(fence));
		const socket = socketOf(this.client);
		if (
			socket === native &&
			!this.client.isClosed() &&
			this.client.protocol.connected
		)
			void this.client
				.flush()
				.then(reply.resolve, () => this.retireClosedSockets());
		this.retireClosedSockets();
		return reply.promise;
	}

	retireClosedSockets(): void {
		const protocol = this.client.protocol;
		if (this.client.isClosed()) protocol.resetOutbound();
		const socket = socketOf(this.client);
		for (const fence of this.progress) {
			const old = fence.socket;
			if (old.destroyed && (socket !== old || protocol.outbound.size() === 0))
				fence.reply.resolve();
		}
	}

	async drain(): Promise<void> {
		this.flush();
		this.retireClosedSockets();
		await Promise.all(this.active);
	}
}
