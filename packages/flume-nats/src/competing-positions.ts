import { SubscriptionStart, Topic } from "@joaofnds/flume";
import {
	MAX_LEASE_MS,
	PositionResource,
	PresentPosition,
	Subscription,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";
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
} from "./position-config";
import { SharedStreams } from "./shared-streams";
import { TopicConsumers } from "./topic-consumers";

/** Any shorter, and a park or a redrive repeated after a crash can store its event twice. */
const MOVE_DUPLICATE_WINDOW_NS = nanos(4 * MAX_LEASE_MS);

const DELIVER_POLICY: Readonly<Record<SubscriptionStart, DeliverPolicy>> = {
	new: DeliverPolicy.New,
	retained: DeliverPolicy.All,
};

interface PositionParts {
	readonly position: ConsumerInfo;
	readonly parking: StreamInfo;
	readonly redrive: ConsumerInfo;
	readonly redriveStream: StreamInfo;
}

export class CompetingPositions {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		private readonly consumers: TopicConsumers,
		private readonly shared: SharedStreams,
	) {}

	async inspect(subscription: Subscription): Promise<PositionResource> {
		const position = await this.consumers.maybeConsumer(
			subscription.topic,
			consumerName(subscription),
		);
		const parking = await this.maybeStreamInfo(
			parkingStreamName(subscription.topic),
		);
		const redrive = await this.maybeRedriveConsumer(subscription);
		const redriveStream = await this.maybeStreamInfo(
			redriveStreamName(subscription.topic),
		);
		if (
			position === undefined ||
			redrive === undefined ||
			redriveStream === undefined
		) {
			return {
				kind: "absent",
				lost: parking === undefined ? ["messages", "parking"] : ["messages"],
			};
		}

		if (parking === undefined) return { kind: "absent", lost: ["parking"] };

		return this.present(subscription, {
			position,
			parking,
			redrive,
			redriveStream,
		});
	}

	async create(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		const position = await this.consumers.ensureExists(subscription.topic, {
			...positionConfig(subscription),
			durable_name: consumerName(subscription),
			deliver_policy: DELIVER_POLICY[start],
		});
		const parking = await this.createParking(subscription.topic);
		const redriveStream = await this.createRedriveStream(subscription.topic);
		const redrive = await this.createRedriveConsumer(subscription);

		return this.present(subscription, {
			position,
			parking,
			redrive,
			redriveStream,
		});
	}

	async reconcile(subscription: Subscription): Promise<void> {
		const session = this.session();

		for (const stream of [
			topicStreamName(subscription.topic),
			redriveStreamName(subscription.topic),
		]) {
			await this.requests.maybeMissing(() =>
				session.manager.consumers.update(
					stream,
					consumerName(subscription),
					positionConfig(subscription),
				),
			);
		}

		await this.shared.reconcile(parkingStreamName(subscription.topic));
		await this.shared.reconcile(redriveStreamName(subscription.topic));
	}

	async deleteMoved(subscription: SubscriptionAddress): Promise<void> {
		const { consumers, streams } = this.session().manager;
		const redriveStream = redriveStreamName(subscription.topic);

		await this.requests.maybeMissing(() =>
			streams.purge(parkingStreamName(subscription.topic), {
				filter: parkingSubject(subscription),
			}),
		);

		await this.requests.maybeMissing(() =>
			consumers.delete(redriveStream, consumerName(subscription)),
		);

		await this.requests.maybeMissing(() =>
			streams.purge(redriveStream, { filter: redriveSubject(subscription) }),
		);
	}

	private maybeStreamInfo(name: string): Promise<StreamInfo | undefined> {
		return this.requests.maybeMissing(() =>
			this.session().manager.streams.info(name),
		);
	}

	private maybeRedriveConsumer(
		subscription: Subscription,
	): Promise<ConsumerInfo | undefined> {
		return this.requests.maybeMissing(() =>
			this.session().manager.consumers.info(
				redriveStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
	}

	private present(
		subscription: Subscription,
		{ position, parking, redrive, redriveStream }: PositionParts,
	): PresentPosition {
		return presentPosition(
			[
				...positionSettings(subscription, position, "position"),
				...positionSettings(subscription, redrive, "redrive"),
				...this.shared.drift("parking", parking),
				...this.shared.drift("redrive", redriveStream),
			],
			[position, redrive],
		);
	}

	private createParking(topic: Topic): Promise<StreamInfo> {
		const session = this.session();
		const name = parkingStreamName(topic);

		return this.requests.ensureExists({
			create: () =>
				session.manager.streams.add({
					...this.shared.created,
					name,
					subjects: [parkingSubjects(topic)],
					duplicate_window: MOVE_DUPLICATE_WINDOW_NS,
				}),
			read: () => session.manager.streams.info(name),
			lost: ["parking"],
		});
	}

	private createRedriveStream(topic: Topic): Promise<StreamInfo> {
		const session = this.session();
		const name = redriveStreamName(topic);

		return this.requests.ensureExists({
			create: () =>
				session.manager.streams.add({
					...this.shared.created,
					name,
					subjects: [redriveSubjects(topic)],
					retention: RetentionPolicy.Workqueue,
					duplicate_window: MOVE_DUPLICATE_WINDOW_NS,
				}),
			read: () => session.manager.streams.info(name),
			lost: ["messages"],
		});
	}

	private createRedriveConsumer(
		subscription: Subscription,
	): Promise<ConsumerInfo> {
		const session = this.session();
		const stream = redriveStreamName(subscription.topic);
		const name = consumerName(subscription);

		return this.requests.ensureExists({
			create: () =>
				session.manager.consumers.add(stream, {
					...positionConfig(subscription),
					durable_name: name,
					filter_subject: redriveSubject(subscription),
					deliver_policy: DeliverPolicy.All,
				}),
			read: () => session.manager.consumers.info(stream, name),
			lost: ["messages"],
		});
	}
}
