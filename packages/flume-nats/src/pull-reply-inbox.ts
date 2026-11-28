import { NatsConnection, SubscriptionOptions } from "@nats-io/nats-core";

export class PullReplyInbox {
	private readonly ended = new AbortController();
	readonly revoked: AbortSignal = this.ended.signal;
	readonly connection: NatsConnection;

	constructor(connection: NatsConnection) {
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
				return receive(error, msg);
			},
		};
	}
}
