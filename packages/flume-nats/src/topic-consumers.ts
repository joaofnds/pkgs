import { Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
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
		const session = this.session();
		const stream = topicStreamName(topic);

		return this.requests.ensureExists({
			create: () => session.manager.consumers.add(stream, config),
			read: () => session.manager.consumers.info(stream, config.durable_name),
			lost: ["messages"],
		});
	}

	async deleteAll(subscription: SubscriptionAddress): Promise<void> {
		const session = this.session();
		const stream = topicStreamName(subscription.topic);

		for (const consumer of await this.namesOf(subscription)) {
			await this.requests.maybeMissing(() =>
				session.manager.consumers.delete(stream, consumer),
			);
		}
	}

	private async namesOf(
		subscription: SubscriptionAddress,
	): Promise<ReadonlySet<string>> {
		const session = this.session();
		const listed = await this.requests.maybeMissing(() =>
			listedConsumers(session.connection, topicStreamName(subscription.topic)),
		);
		const read = (listed ?? [])
			.map(({ name }) => name)
			.filter(
				(name) =>
					maybeSubscriptionOfPosition(subscription.topic, name)?.key() ===
					subscription.key(),
			);

		return new Set([consumerName(subscription), ...read]);
	}
}
