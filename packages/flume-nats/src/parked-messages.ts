import { FlumeInstance, SubscriptionAddress } from "@joaofnds/flume/adapter";
import { JetStreamManager, StoredMsg } from "@nats-io/jetstream";

import { maybeMissing, untilAnswered } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { parkingStreamName, parkingSubject } from "./nats-names";
import { maybeFirstOnSubject } from "./stream-lookups";

export interface ParkedRange {
	readonly from: number;
	readonly limit: number;
}

export class ParkedMessages {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	async read(
		subscription: SubscriptionAddress,
		{ from, limit }: ParkedRange,
		signal: AbortSignal,
	): Promise<readonly StoredMsg[]> {
		const session = this.session();
		const { clock, random } = this.instance;
		const messages: StoredMsg[] = [];
		let next = from;

		while (messages.length < limit) {
			const message = await untilAnswered(
				() => maybeFirstParked(session.manager, subscription, next),
				{ clock, random, signal },
			);
			if (message === undefined) break;

			messages.push(message);
			next = message.seq + 1;
		}

		return messages;
	}
}

function maybeFirstParked(
	manager: JetStreamManager,
	subscription: SubscriptionAddress,
	from: number,
): Promise<StoredMsg | undefined> {
	return maybeMissing(() =>
		maybeFirstOnSubject(manager, {
			stream: parkingStreamName(subscription.topic),
			subject: parkingSubject(subscription),
			from,
		}),
	);
}
