import {
	SubscriptionAddress,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	ConsumerConfig,
	ConsumerInfo,
	JetStreamApiCodes,
} from "@nats-io/jetstream";
import { AnsweredRequests } from "./answered-requests";
import { isApiError } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { listedConsumers } from "./listed-consumers";
import {
	consumerName,
	subscriptionOfPosition,
	topicStreamName,
} from "./nats-names";

/** The consumers on a topic's stream, one for each competing subscription and one for each instance of a broadcast one. */
export class TopicConsumers {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
	) {}

	find(topic: Topic, consumer: string): Promise<ConsumerInfo | undefined> {
		return this.requests.unlessMissing(() =>
			this.session().manager.consumers.info(topicStreamName(topic), consumer),
		);
	}

	async ensure(topic: Topic, config: Partial<ConsumerConfig>): Promise<void> {
		try {
			await this.requests.ensure(() =>
				this.session().manager.consumers.add(topicStreamName(topic), config),
			);
		} catch (cause) {
			if (isApiError(cause, JetStreamApiCodes.StreamNotFound))
				throw new TopologyLostError(cause);

			throw cause;
		}
	}

	/** Deletes the subscription's competing consumer and the broadcast consumer of each instance that reads it, whether or not that instance still runs. */
	async deleteAll(subscription: SubscriptionAddress): Promise<void> {
		const { consumers } = this.session().manager;
		const stream = topicStreamName(subscription.topic);

		for (const consumer of await this.namesOf(subscription))
			await this.requests.unlessMissing(() =>
				consumers.delete(stream, consumer),
			);
	}

	private async namesOf(
		subscription: SubscriptionAddress,
	): Promise<ReadonlySet<string>> {
		const { topic } = subscription;
		const { connection } = this.session();
		const listed = await this.requests.unlessMissing(() =>
			listedConsumers(connection, topicStreamName(topic)),
		);
		const read = (listed ?? [])
			.map(({ name }) => name)
			.filter(
				(name) =>
					subscriptionOfPosition(topic, name)?.key() === subscription.key(),
			);

		return new Set([consumerName(subscription), ...read]);
	}
}
