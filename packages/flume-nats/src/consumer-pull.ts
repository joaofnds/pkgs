import { CancelTimer, Clock } from "@joaofnds/flume";
import {
	Msg,
	NatsConnection,
	Subscription,
	TimeoutError,
} from "@nats-io/transport-node";
import { JetStreamDelivery } from "./nats-delivered-message";
import { Pull } from "./pull-source";
import { PullStatusError } from "./pull-status-error";
import { ReplyDelivery } from "./reply-delivery";

const NO_MESSAGES = 404;
const PULL_EXPIRED = 408;

export class ConsumerPull implements Pull {
	private readonly dueAt: number;
	private unanswered?: TimeoutError;
	private cancelSilenceLimit: CancelTimer;

	constructor(
		private readonly replies: Subscription,
		private readonly props: {
			readonly batch: number;
			readonly expiresMs: number;
			readonly allowedSilenceMs: number;
			readonly clock: Clock;
			readonly settlements: Pick<NatsConnection, "request">;
		},
	) {
		this.dueAt = props.clock.monotonicNow() + props.expiresMs;
		this.cancelSilenceLimit = this.limitSilence();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		let delivered = 0;

		try {
			for await (const reply of this.replies) {
				this.cancelSilenceLimit();
				this.cancelSilenceLimit = this.limitSilence();

				if (isStatus(reply)) {
					const { code, description } = reply.headers;
					if (code === NO_MESSAGES || code === PULL_EXPIRED) return;

					throw new PullStatusError(code, description);
				}

				yield new ReplyDelivery(reply, this.props.settlements);
				delivered++;

				if (delivered === this.props.batch) return;
			}

			if (this.unanswered) throw this.unanswered;
		} finally {
			this.stop();
		}
	}

	stop(): void {
		this.cancelSilenceLimit();
		if (!this.replies.isClosed()) this.replies.unsubscribe();
	}

	private limitSilence(): CancelTimer {
		const { clock, allowedSilenceMs } = this.props;
		const untilDueMs = Math.max(0, this.dueAt - clock.monotonicNow());

		return clock.after(untilDueMs + allowedSilenceMs, () => {
			this.unanswered = new TimeoutError();
			this.stop();
		});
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
