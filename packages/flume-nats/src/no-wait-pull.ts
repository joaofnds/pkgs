import { CancelTimer, Clock } from "@joaofnds/flume";
import { ConsumerNotification } from "@nats-io/jetstream";
import {
	Msg,
	NatsConnection,
	Subscription,
	TimeoutError,
} from "@nats-io/transport-node";
import { Pull } from "./nats-competing-consumer";
import { JetStreamDelivery } from "./nats-delivered-message";
import { PullStatusError } from "./pull-status-error";
import { ReplyDelivery } from "./reply-delivery";

const NO_MESSAGES = 404;
const REQUEST_TIMEOUT = 408;

/** Answers whether the consumer a pull reads still exists, throwing the server's refusal when it does not. */
export interface ConsumerLookup {
	info(): Promise<unknown>;
}

/** The replies to one pull request the server answers at once: the messages ready, then a status or a full batch. */
export class NoWaitPull implements Pull {
	private unanswered?: TimeoutError;
	private readonly cancelDeadline: CancelTimer;

	constructor(
		private readonly replies: Subscription,
		private readonly props: {
			readonly maxMessages: number;
			readonly expiresMs: number;
			readonly clock: Clock;
			readonly connection: NatsConnection;
			readonly consumer: ConsumerLookup;
		},
	) {
		this.cancelDeadline = props.clock.after(props.expiresMs, () => {
			this.unanswered = new TimeoutError();
			this.stop();
		});
	}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		let delivered = 0;
		try {
			for await (const reply of this.replies) {
				if (isStatus(reply)) {
					const { code, description } = reply.headers;
					if (code === NO_MESSAGES || code === REQUEST_TIMEOUT) return;

					await this.props.consumer.info();
					throw new PullStatusError(code, description);
				}

				yield new ReplyDelivery(reply, this.props.connection);
				delivered++;
				if (delivered === this.props.maxMessages) return;
			}
			if (this.unanswered) throw this.unanswered;
		} finally {
			this.stop();
		}
	}

	async *status(): AsyncIterable<ConsumerNotification> {}

	stop(): void {
		this.cancelDeadline();
		if (!this.replies.isClosed()) this.replies.unsubscribe();
	}
}

function isStatus(
	reply: Msg,
): reply is Msg & { headers: NonNullable<Msg["headers"]> } {
	return (
		reply.headers !== undefined &&
		reply.headers.code !== 0 &&
		reply.data.length === 0
	);
}
