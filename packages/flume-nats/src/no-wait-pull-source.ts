import { Clock } from "@joaofnds/flume";
import { createInbox, NatsConnection } from "@nats-io/transport-node";
import { Pull, PullSource } from "./nats-competing-consumer";
import { ConsumerLookup, NoWaitPull } from "./no-wait-pull";

/** Pulls only the messages a consumer holds ready, so a pull never waits for one to arrive or come due. */
export class NoWaitPullSource implements PullSource {
	constructor(
		private readonly props: {
			readonly connection: NatsConnection;
			readonly consumer: ConsumerLookup;
			readonly subject: string;
			readonly clock: Clock;
		},
	) {}

	async fetch(options: {
		max_messages: number;
		expires: number;
	}): Promise<Pull> {
		const { connection, consumer, subject, clock } = this.props;
		const inbox = createInbox();
		const pull = new NoWaitPull(connection.subscribe(inbox), {
			maxMessages: options.max_messages,
			expiresMs: options.expires,
			clock,
			connection,
			consumer,
		});

		try {
			connection.publish(
				subject,
				JSON.stringify({ batch: options.max_messages, no_wait: true }),
				{ reply: inbox },
			);
		} catch (cause) {
			pull.stop();
			throw cause;
		}
		return pull;
	}
}
