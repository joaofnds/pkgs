import {
	MAX_LEASE_MS,
	PositionResource,
	Subscription,
	SubscriptionAddress,
	SubscriptionStart,
	Topic,
} from "@joaofnds/flume";
import {
	ConsumerInfo,
	DeliverPolicy,
	RetentionPolicy,
	StreamInfo,
} from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { AnsweredRequests } from "./answered-requests";
import { JetStreamSession } from "./jetstream-session";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	redriveStreamName,
	redriveSubject,
	redriveSubjects,
	topicStreamName,
} from "./nats-names";
import {
	positionConfig,
	positionSettings,
	presentPosition,
	reconciledConfig,
} from "./position-config";
import { StreamReplicas } from "./stream-replicas";
import { TopicConsumers } from "./topic-consumers";

/** Four of the longest lease, so a park or a redrive repeated after a crash within four leases of any subscription is dropped. */
const MOVE_DUPLICATE_WINDOW = nanos(4 * MAX_LEASE_MS);

const DELIVER_POLICY: Readonly<Record<SubscriptionStart, DeliverPolicy>> = {
	new: DeliverPolicy.New,
	retained: DeliverPolicy.All,
};

/** The position each competing subscription's instances share, its parking and its redrive route. */
export class CompetingPositions {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		private readonly consumers: TopicConsumers,
		private readonly replicas: StreamReplicas,
	) {}

	async inspect(subscription: Subscription): Promise<PositionResource> {
		const { topic } = subscription;
		const position = await this.consumers.find(
			topic,
			consumerName(subscription),
		);
		const parking = await this.stream(parkingStreamName(topic));
		const redrive = await this.redriveConsumer(subscription);
		const redriveStream = await this.stream(redriveStreamName(topic));
		if (
			position === undefined ||
			redrive === undefined ||
			redriveStream === undefined
		)
			return {
				kind: "absent",
				lost: parking === undefined ? ["messages", "parking"] : ["messages"],
			};

		if (parking === undefined) return { kind: "absent", lost: ["parking"] };

		return presentPosition(
			[
				...positionSettings(subscription, position, "position"),
				...positionSettings(subscription, redrive, "redrive"),
				...this.replicas.missing("parking", parking),
				...this.replicas.missing("redrive", redriveStream),
			],
			[position, redrive],
		);
	}

	async create(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		await this.consumers.ensure(subscription.topic, {
			...positionConfig(subscription),
			durable_name: consumerName(subscription),
			deliver_policy: DELIVER_POLICY[start],
		});
		await this.createParking(subscription.topic);
		await this.createRedriveRoute(subscription);
	}

	async reconcile(subscription: Subscription): Promise<void> {
		const { topic } = subscription;
		const { consumers } = this.session().manager;

		for (const stream of [topicStreamName(topic), redriveStreamName(topic)])
			await this.requests.unlessMissing(() =>
				consumers.update(
					stream,
					consumerName(subscription),
					reconciledConfig(subscription),
				),
			);

		await this.replicas.raise(parkingStreamName(topic));
		await this.replicas.raise(redriveStreamName(topic));
	}

	/** Empties the subscription's parking and deletes its redrive route, whose streams its siblings share. */
	async deleteMoved(subscription: SubscriptionAddress): Promise<void> {
		const { consumers, streams } = this.session().manager;
		const redriveStream = redriveStreamName(subscription.topic);

		await this.requests.unlessMissing(() =>
			streams.purge(parkingStreamName(subscription.topic), {
				filter: parkingSubject(subscription),
			}),
		);
		await this.requests.unlessMissing(() =>
			consumers.delete(redriveStream, consumerName(subscription)),
		);
		await this.requests.unlessMissing(() =>
			streams.purge(redriveStream, { filter: redriveSubject(subscription) }),
		);
	}

	private stream(name: string): Promise<StreamInfo | undefined> {
		return this.requests.unlessMissing(() =>
			this.session().manager.streams.info(name),
		);
	}

	private redriveConsumer(
		subscription: Subscription,
	): Promise<ConsumerInfo | undefined> {
		return this.requests.unlessMissing(() =>
			this.session().manager.consumers.info(
				redriveStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
	}

	private createParking(topic: Topic): Promise<void> {
		return this.requests.ensure(() =>
			this.session().manager.streams.add({
				name: parkingStreamName(topic),
				subjects: [parkingSubjects(topic)],
				duplicate_window: MOVE_DUPLICATE_WINDOW,
				num_replicas: this.replicas.declared,
			}),
		);
	}

	private async createRedriveRoute(subscription: Subscription): Promise<void> {
		const { consumers, streams } = this.session().manager;
		const stream = redriveStreamName(subscription.topic);

		await this.requests.ensure(() =>
			streams.add({
				name: stream,
				subjects: [redriveSubjects(subscription.topic)],
				retention: RetentionPolicy.Workqueue,
				duplicate_window: MOVE_DUPLICATE_WINDOW,
				num_replicas: this.replicas.declared,
			}),
		);
		await this.requests.ensure(() =>
			consumers.add(stream, {
				...positionConfig(subscription),
				durable_name: consumerName(subscription),
				filter_subject: redriveSubject(subscription),
				deliver_policy: DeliverPolicy.All,
			}),
		);
	}
}
