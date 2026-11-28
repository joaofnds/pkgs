import { Socket } from "node:net";
import { JsMsg } from "@nats-io/jetstream";
import { NatsConnection, SubscriptionOptions } from "@nats-io/nats-core";

export class PullReplyInbox {
	private readonly received = new WeakMap<object, Socket>();
	private readonly ended = new AbortController();
	readonly revoked: AbortSignal = this.ended.signal;
	readonly connection: NatsConnection;

	constructor(
		connection: NatsConnection,
		private readonly socket: () => Socket | undefined,
	) {
		// JetStream's iterator can queue the native stop behind a held handler.
		// Observe the reply callback on this consumer's connection view so its
		// drain can advance to the SDK's original error.
		const subscribe: NatsConnection["subscribe"] = (subject, options) =>
			connection.subscribe(subject, this.watch(subject, options));
		this.connection = new Proxy(connection, {
			get(target, key) {
				if (key === "subscribe") return subscribe;

				const member: unknown = Reflect.get(target, key, target);
				return typeof member === "function" ? member.bind(target) : member;
			},
		});
	}

	// JetStream 3.4.0 queues a JsMsgImpl wrapping the exact Msg its inbox
	// received. Key by object identity so a buffered delivery retains its
	// source socket, while discarded deliveries need no cleanup.
	socketFor(delivery: JsMsg): Socket | undefined {
		if ("msg" in delivery && delivery.msg && typeof delivery.msg === "object")
			return this.received.get(delivery.msg);
		return undefined;
	}

	private watch(
		subject: string,
		options?: SubscriptionOptions,
	): SubscriptionOptions | undefined {
		const receive = options?.callback;
		if (!receive) return options;

		return {
			...options,
			callback: (error, msg) => {
				if (error || (msg.subject === subject && msg.headers?.code === 400))
					this.ended.abort();
				else if (msg.subject !== subject && msg.reply) {
					const socket = this.socket();
					if (socket) this.received.set(msg, socket);
				}
				return receive(error, msg);
			},
		};
	}
}
