import {
	broadcastThresholdMs,
	PositionResource,
	PresentPosition,
	Subscription,
} from "@joaofnds/flume/adapter";
import { ConsumerInfo, DeliverPolicy } from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";

import { maybeMissing } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { positionName, topicStreamName } from "./nats-names";
import {
	positionConfig,
	positionSettings,
	presentPosition,
} from "./position-config";
import { TopicConsumers } from "./topic-consumers";

export class BroadcastPositions {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly consumers: TopicConsumers,
		private readonly instanceId: string,
	) {}

	async inspect(subscription: Subscription): Promise<PositionResource> {
		const position = await this.consumers.maybeConsumer(
			subscription.topic,
			positionName(subscription, this.instanceId),
		);
		if (position === undefined) return { kind: "absent", lost: ["messages"] };

		return present(subscription, position);
	}

	async create(subscription: Subscription): Promise<PresentPosition> {
		const position = await this.consumers.ensureExists(subscription.topic, {
			...positionConfig(subscription),
			durable_name: positionName(subscription, this.instanceId),
			deliver_policy: DeliverPolicy.New,
			inactive_threshold: nanos(broadcastThresholdMs(subscription.leaseMs)),
		});
		return present(subscription, position);
	}

	async delete(subscription: Subscription): Promise<void> {
		await maybeMissing(() =>
			this.session().manager.consumers.delete(
				topicStreamName(subscription.topic),
				positionName(subscription, this.instanceId),
			),
		);
	}
}

function present(
	subscription: Subscription,
	position: ConsumerInfo,
): PresentPosition {
	return presentPosition(positionSettings(subscription, position, "position"), [
		position,
	]);
}
