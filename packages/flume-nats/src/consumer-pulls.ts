import { Clock } from "@joaofnds/flume";
import { createInbox, nanos, NatsConnection } from "@nats-io/transport-node";

import { ConsumerPull } from "./consumer-pull";
import { Pull, PullRequest, PullSource } from "./pull-source";

const ALLOWED_SILENCE_MS = 2_000;

export type PullKind = "waiting" | "ready";

export class ConsumerPulls implements PullSource {
	constructor(
		private readonly props: {
			readonly connection: Pick<NatsConnection, "subscribe" | "publish">;
			readonly settlements: Pick<NatsConnection, "request">;
			readonly subject: string;
			readonly kind: PullKind;
			readonly clock: Clock;
			readonly lookup: () => Promise<unknown>;
		},
	) {}

	pull({ batch, expiresMs }: PullRequest): Pull {
		const { connection, settlements, subject, kind, clock } = this.props;
		const waits = kind === "waiting";
		const inbox = createInbox();
		const pull = new ConsumerPull(connection.subscribe(inbox), {
			batch,
			expiresMs: waits ? expiresMs : 0,
			allowedSilenceMs: ALLOWED_SILENCE_MS,
			clock,
			settlements,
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
