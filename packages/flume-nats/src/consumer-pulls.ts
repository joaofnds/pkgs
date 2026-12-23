import { Clock } from "@joaofnds/flume";
import { createInbox, NatsConnection, nanos } from "@nats-io/transport-node";
import { ConsumerPull } from "./consumer-pull";
import { Pull, PullRequest, PullSource } from "./nats-consumer";

/** How long the server may stay silent past the moment it is due to end a pull, or past a later reply. */
const ANSWER_LATENESS_MS = 2_000;

/** Whether a pull waits for messages to arrive, or takes only those the consumer holds ready. */
export type PullKind = "waiting" | "ready";

/**
 * Pulls from one consumer, each pull one request on an inbox of its own.
 * `@nats-io/jetstream`'s fetch asks again for its whole batch when the
 * connection comes back, so a caller with some of the batch in hand gets
 * more than it asked for.
 */
export class ConsumerPulls implements PullSource {
	constructor(
		private readonly props: {
			readonly connection: NatsConnection;
			readonly subject: string;
			readonly kind: PullKind;
			readonly clock: Clock;
			/** Rejects with the server's refusal when the consumer is gone. */
			readonly lookup: () => Promise<unknown>;
		},
	) {}

	pull({ batch, expiresMs }: PullRequest): Pull {
		const { connection, subject, kind, clock } = this.props;
		const waits = kind === "waiting";
		const inbox = createInbox();
		const pull = new ConsumerPull(connection.subscribe(inbox), {
			batch,
			expiresMs: waits ? expiresMs : 0,
			latenessMs: ANSWER_LATENESS_MS,
			clock,
			connection,
		});

		try {
			connection.publish(
				subject,
				JSON.stringify(
					waits
						? { batch, expires: nanos(expiresMs) }
						: { batch, no_wait: true },
				),
				{ reply: inbox },
			);
		} catch (cause) {
			pull.stop();
			throw cause;
		}
		return pull;
	}

	lookup(): Promise<unknown> {
		return this.props.lookup();
	}
}
