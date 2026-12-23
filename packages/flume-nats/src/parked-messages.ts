import {
	FlumeInstance,
	SubscriptionAddress,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { JetStreamManager, StoredMsg } from "@nats-io/jetstream";
import { unlessMissing, untilAnswered } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { parkingStreamName, parkingSubject } from "./nats-names";
import { deniedPermission } from "./publish-failure";
import { firstOnSubject } from "./stream-lookups";

export interface ParkedRange {
	/** The first stream sequence to read. */
	readonly from: number;
	readonly limit: number;
}

/** The messages parked for a subscription, which its topic's other subscriptions park beside. */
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
		const { manager } = this.session();
		const { clock, random } = this.instance;
		const messages: StoredMsg[] = [];
		let next = from;

		while (messages.length < limit) {
			const message = await untilAnswered(
				() => firstParked(manager, subscription, next),
				{ clock, random, signal },
			);
			if (message === undefined) break;

			messages.push(message);
			next = message.seq + 1;
		}

		return messages;
	}
}

async function firstParked(
	manager: JetStreamManager,
	subscription: SubscriptionAddress,
	from: number,
): Promise<StoredMsg | undefined> {
	try {
		return await unlessMissing(() =>
			firstOnSubject(manager, {
				stream: parkingStreamName(subscription.topic),
				subject: parkingSubject(subscription),
				from,
			}),
		);
	} catch (cause) {
		if (deniedPermission(cause))
			throw new TopologyReadRefusedError("permission", cause);

		throw cause;
	}
}
