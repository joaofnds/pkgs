import {
	Bytes,
	DeliveredMessage,
	DeliveryExecution,
	Topic,
} from "@joaofnds/flume";

import { UnsupportedRetryDelayError } from "./unsupported-retry-delay-error";

export class RedisDeliveredMessage implements DeliveredMessage {
	readonly retrySchedule = "native-idle";
	private settlement?: Promise<void>;
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly instanceId?: string;
	readonly provenance: NonNullable<DeliveredMessage["provenance"]>;
	readonly disposition: NonNullable<DeliveredMessage["disposition"]>;
	readonly replayId?: string;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	readonly execution: DeliveryExecution;
	readonly park: DeliveredMessage["park"];
	private readonly retry: () => Promise<void>;
	private readonly acker: () => Promise<void>;

	constructor(
		message: Pick<
			DeliveredMessage,
			| "topic"
			| "id"
			| "body"
			| "deliveryCount"
			| "instanceId"
			| "invalidFrame"
			| "replayId"
			| "park"
			| "ack"
		> & {
			execution: DeliveryExecution;
			disposition: NonNullable<DeliveredMessage["disposition"]>;
			releaseRetry: () => Promise<void>;
			generation: string;
			route: "live" | "replay";
		},
	) {
		this.topic = message.topic;
		this.id = message.id;
		this.body = message.body;
		this.deliveryCount = message.deliveryCount;
		this.instanceId = message.instanceId;
		this.execution = message.execution;
		this.disposition = message.disposition;
		this.provenance = {
			generation: message.generation,
			position: message.id,
			route: message.route,
		};
		this.replayId = message.replayId;
		this.invalidFrame = message.invalidFrame;
		this.park = message.park;
		this.acker = message.ack;
		this.retry = message.releaseRetry;
	}

	ack(): Promise<void> {
		this.settlement ??= this.acker();
		return this.settlement;
	}

	async nack(delayMs?: number): Promise<void> {
		if (delayMs !== undefined) throw new UnsupportedRetryDelayError();
		this.execution.assertCanSettle();
		// Release the credit while Redis retains the original in the PEL for native retry.
		await this.retry();
	}
}
