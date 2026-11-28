import { Socket } from "node:net";
import { DeliveryBatch } from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { NatsConnection, SubscriptionOptions } from "@nats-io/nats-core";
import { minimumFetchExpiresMs, pullHeartbeatMs } from "./consume-options";

interface Pull {
	socket: Socket;
	batch: DeliveryBatch;
	count: number;
	requested: number;
	expires: number;
	cancel: () => void;
	epoch: AbortSignal;
	empty?: () => void;
	submitted: boolean;
	completed: boolean;
	inbox?: string;
}

/** The SDK reissues even a finite fetch on reconnect, to the original inbox. */
export class PullReplyInbox {
	private readonly received = new WeakMap<
		object,
		{ socket: Socket; reply: string }
	>();
	private active?: Pull;
	readonly connection: NatsConnection;

	constructor(
		native: NatsConnection,
		private readonly socket: () => Socket | undefined,
		private readonly progress: (socket: Socket) => Promise<void>,
	) {
		const subscribe: NatsConnection["subscribe"] = (subject, options) =>
			native.subscribe(subject, this.watch(subject, options));
		const publish: NatsConnection["publish"] = (subject, data, options) => {
			const pull = this.active;
			if (
				!pull ||
				!options?.reply ||
				options.reply !== pull.inbox ||
				pull.submitted ||
				!this.isCurrent(pull.socket)
			)
				return;
			const remaining = Math.min(
				pull.expires,
				pull.batch.remainingPullWaitMs(),
			);
			if (remaining < minimumFetchExpiresMs) {
				pull.cancel();
				return;
			}
			if (pull.empty) {
				// The native response distinguishes eligible redelivery from another holder's lease.
				// At MaxAckPending JetStream can hold a no-wait request while no
				// credit is available. Bound that physical request independently.
				pull.expires = Math.min(remaining, 50);
				data = JSON.stringify({
					batch: 1,
					no_wait: true,
					expires: pull.expires * 1_000_000,
				});
			} else if (remaining < pull.expires) {
				// The SDK queued this function in its message iterator. Bound the native
				// wire expiry again after any event-loop pause since fetch creation.
				const command = JSON.parse(
					typeof data === "string" ? data : new TextDecoder().decode(data),
				);
				command.expires = remaining * 1_000_000;
				command.idle_heartbeat = pullHeartbeatMs(remaining) * 1_000_000;
				data = JSON.stringify(command);
				pull.expires = remaining;
			}
			// The SDK executes this queued iterator function even after stop() has
			// unsubscribed. Only a live receiving binding can put NEXT on the wire.
			if (pull.epoch.aborted || !this.isCurrent(pull.socket)) return;
			pull.submitted = true;
			native.publish(subject, data, options);
		};
		this.connection = new Proxy(native, {
			get(target, key) {
				if (key === "subscribe") return subscribe;
				if (key === "publish") return publish;
				const member: unknown = Reflect.get(target, key, target);
				return typeof member === "function" ? member.bind(target) : member;
			},
		});
	}

	begin(
		socket: Socket,
		batch: DeliveryBatch,
		expires: number,
		epoch: AbortSignal,
		cancel: () => void,
		requested = batch.count,
		empty?: () => void,
	) {
		const pull: Pull = {
			socket,
			batch,
			count: 0,
			requested,
			empty,
			expires,
			cancel,
			epoch,
			submitted: false,
			completed: false,
		};
		this.active = pull;
		return () => {
			if (this.active === pull) this.active = undefined;
			if (!pull.submitted || pull.completed) return batch.release();
			// Iterator cancellation unsubscribes locally. Retain unfilled credits
			// until the server could no longer deliver, even after a delayed write.
			// A local socket close ends further writes. Its final write can still
			// have reached the broker immediately before disconnection.
			void this.progress(pull.socket).then(() => {
				const expiry = setTimeout(() => batch.release(), pull.expires);
				expiry.unref();
			});
		};
	}

	isCurrent(socket: Socket): boolean {
		return !socket.destroyed && socket === this.socket();
	}

	originFor(delivery: JsMsg) {
		if ("msg" in delivery && delivery.msg && typeof delivery.msg === "object")
			return this.received.get(delivery.msg);
		return undefined;
	}

	private watch(
		subject: string,
		options?: SubscriptionOptions,
	): SubscriptionOptions | undefined {
		const receive = options?.callback;
		const pull = this.active;
		if (!receive || !pull) return options;
		pull.inbox = subject;
		return {
			...options,
			callback: (error, msg) => {
				if (
					!error &&
					msg.subject === subject &&
					(msg.headers?.code === 404 || msg.headers?.code === 408) &&
					pull.empty
				) {
					pull.completed = true;
					if (this.active === pull) pull.empty();
					return;
				}
				if (!error && msg.subject !== subject && msg.reply) {
					if (
						this.active !== pull ||
						!pull.submitted ||
						!this.isCurrent(pull.socket)
					)
						return;
					this.received.set(msg, { socket: pull.socket, reply: msg.reply });
					if (++pull.count === pull.requested) pull.completed = true;
				} else if (
					!error &&
					msg.subject === subject &&
					msg.headers?.code === 408
				)
					pull.completed = true;
				return receive(error, msg);
			},
		};
	}
}
