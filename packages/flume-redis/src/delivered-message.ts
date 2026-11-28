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
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	readonly execution: DeliveryExecution;
	readonly park: DeliveredMessage["park"];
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
			| "park"
			| "ack"
		> & {
			execution: DeliveryExecution;
			generation: string;
		},
	) {
		this.topic = message.topic;
		this.id = message.id;
		this.body = message.body;
		this.deliveryCount = message.deliveryCount;
		this.instanceId = message.instanceId;
		this.execution = message.execution;
		this.provenance = { generation: message.generation, position: message.id };
		this.invalidFrame = message.invalidFrame;
		this.park = message.park;
		this.acker = message.ack;
	}

	ack(): Promise<void> {
		this.settlement ??= this.acker();
		return this.settlement;
	}

	async nack(delayMs?: number): Promise<void> {
		if (delayMs !== undefined) throw new UnsupportedRetryDelayError();
		this.execution.assertCanSettle();
		// No-op: entry stays in the PEL; the reclaim loop redelivers it after minIdleTime.
	}
}
