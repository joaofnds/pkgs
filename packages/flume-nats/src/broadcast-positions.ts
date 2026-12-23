import {
	broadcastThresholdMs,
	PositionResource,
	Subscription,
} from "@joaofnds/flume";
import { DeliverPolicy } from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { unlessMissing } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { positionName, topicStreamName } from "./nats-names";
import {
	positionConfig,
	positionSettings,
	presentPosition,
} from "./position-config";
import { TopicConsumers } from "./topic-consumers";

/** This instance's position of each broadcast subscription, a consumer no other instance reads. */
export class BroadcastPositions {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly consumers: TopicConsumers,
		private readonly instanceId: string,
	) {}

	async inspect(subscription: Subscription): Promise<PositionResource> {
		const position = await this.consumers.find(
			subscription.topic,
			positionName(subscription, this.instanceId),
		);
		if (position === undefined) return { kind: "absent", lost: ["messages"] };

		return presentPosition(
			positionSettings(subscription, position, "position"),
			[position],
		);
	}

	create(subscription: Subscription): Promise<void> {
		return this.consumers.ensure(subscription.topic, {
			...positionConfig(subscription),
			durable_name: positionName(subscription, this.instanceId),
			deliver_policy: DeliverPolicy.New,
			inactive_threshold: nanos(broadcastThresholdMs(subscription.leaseMs)),
		});
	}

	/** Asks once, since a stop waits for it and the server deletes the consumer itself once no instance pulls from it. */
	async delete(subscription: Subscription): Promise<void> {
		await unlessMissing(() =>
			this.session().manager.consumers.delete(
				topicStreamName(subscription.topic),
				positionName(subscription, this.instanceId),
			),
		);
	}
}
