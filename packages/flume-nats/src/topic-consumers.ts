import { SubscriptionAddress, Topic, TopologyLostError } from "@joaofnds/flume";
import {
	ConsumerConfig,
	ConsumerInfo,
	JetStreamApiCodes,
} from "@nats-io/jetstream";
import { AnsweredRequests } from "./answered-requests";
import { isApiError } from "./is-api-error";
import { JetStreamSession } from "./jetstream-session";
import { listedConsumers } from "./listed-consumers";
import {
	consumerName,
	subscriptionOfPosition,
	topicStreamName,
} from "./nats-names";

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

	async ensureExists(
		topic: Topic,
		config: Partial<ConsumerConfig>,
	): Promise<void> {
		try {
			await this.requests.ensureExists(() =>
				this.session().manager.consumers.add(topicStreamName(topic), config),
			);
		} catch (cause) {
			if (isApiError(cause, JetStreamApiCodes.StreamNotFound))
				throw new TopologyLostError({ lost: ["messages"], cause });

			throw cause;
		}
	}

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
