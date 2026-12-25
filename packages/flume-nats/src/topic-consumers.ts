import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { ConsumerConfig, ConsumerInfo } from "@nats-io/jetstream";
import { AnsweredRequests } from "./answered-requests";
import { JetStreamSession } from "./jetstream-session";
import { listedConsumers } from "./listed-consumers";
import {
	consumerName,
	maybeSubscriptionOfPosition,
	topicStreamName,
} from "./nats-names";

export class TopicConsumers {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
	) {}

	maybeConsumer(
		topic: Topic,
		consumer: string,
	): Promise<ConsumerInfo | undefined> {
		return this.requests.maybeMissing(() =>
			this.session().manager.consumers.info(topicStreamName(topic), consumer),
		);
	}

	ensureExists(
		topic: Topic,
		config: Partial<ConsumerConfig> & { readonly durable_name: string },
	): Promise<ConsumerInfo> {
		const { consumers } = this.session().manager;
		const stream = topicStreamName(topic);

		return this.requests.ensureExists({
			create: () => consumers.add(stream, config),
			read: () => consumers.info(stream, config.durable_name),
			lost: ["messages"],
		});
	}

	async deleteAll(subscription: SubscriptionAddress): Promise<void> {
		const { consumers } = this.session().manager;
		const stream = topicStreamName(subscription.topic);

		for (const consumer of await this.namesOf(subscription)) {
			await this.requests.maybeMissing(() =>
				consumers.delete(stream, consumer),
			);
		}
	}

	private async namesOf(
		subscription: SubscriptionAddress,
	): Promise<ReadonlySet<string>> {
		const { topic } = subscription;
		const { connection } = this.session();
		const listed = await this.requests.maybeMissing(() =>
			listedConsumers(connection, topicStreamName(topic)),
		);
		const read = (listed ?? [])
			.map(({ name }) => name)
			.filter(
				(name) =>
					maybeSubscriptionOfPosition(topic, name)?.key() ===
					subscription.key(),
			);

		return new Set([consumerName(subscription), ...read]);
	}
}
