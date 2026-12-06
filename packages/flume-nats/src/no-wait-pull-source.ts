import { Clock } from "@joaofnds/flume";
import { createInbox, NatsConnection } from "@nats-io/transport-node";
import { Pull, PullSource } from "./nats-competing-consumer";
import { NoWaitPull } from "./no-wait-pull";

/** Answers whether the consumer a pull reads still exists, throwing the server's refusal when it does not. */
export interface ConsumerLookup {
	info(): Promise<unknown>;
}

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
		const { connection, subject, clock } = this.props;
		const inbox = createInbox();
		const pull = new NoWaitPull(connection.subscribe(inbox), {
			maxMessages: options.max_messages,
			expiresMs: options.expires,
			clock,
			connection,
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

	info(): Promise<unknown> {
		return this.props.consumer.info();
	}
}
