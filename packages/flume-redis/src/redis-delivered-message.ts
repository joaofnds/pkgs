import { Bytes, Topic } from "@joaofnds/flume";
import { DeliveredMessage, DeliveryRoute, Hold } from "@joaofnds/flume/adapter";

import { InvalidRedisEntryError } from "./invalid-redis-entry-error";
import { ENVELOPE_FIELD } from "./redis-keys";
import { respArray } from "./resp-array";
import { StreamId } from "./stream-id";

const ENVELOPE_NAME = Buffer.from(ENVELOPE_FIELD);

export interface HeldEntry {
	readonly id: string;
	readonly deliveryCount: number;
}

export interface Settlement {
	acknowledge(id: string): Promise<void>;
	extend(entry: HeldEntry): Promise<Hold>;
	handBack(entry: HeldEntry, delayMs: number): Promise<Hold>;
	park(entry: HeldEntry, frame: Bytes, signal: AbortSignal): Promise<Hold>;
}

export class RedisDeliveredMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly id: string;
	readonly deliveryCount: number;
	readonly body: Bytes;
	readonly storedAtServerMs: number;
	readonly instanceId?: string;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	private readonly settlement: Settlement;

	private constructor(props: {
		readonly topic: Topic;
		readonly route: DeliveryRoute;
		readonly id: string;
		readonly deliveryCount: number;
		readonly body: Bytes;
		readonly settlement: Settlement;
		readonly instanceId?: string;
		readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	}) {
		this.topic = props.topic;
		this.route = props.route;
		this.id = props.id;
		this.deliveryCount = props.deliveryCount;
		this.body = props.body;
		this.settlement = props.settlement;
		this.instanceId = props.instanceId;
		this.invalidFrame = props.invalidFrame;
		this.storedAtServerMs = StreamId.timeOf(props.id);
	}

	static read(entry: {
		readonly topic: Topic;
		readonly route: DeliveryRoute;
		readonly id: string;
		readonly fields: readonly Buffer[];
		readonly deliveryCount: number;
		readonly settlement: Settlement;
		readonly instanceId?: string;
	}): RedisDeliveredMessage {
		const { fields, ...delivery } = entry;
		const [name, envelope] = fields;
		if (fields.length === 2 && name.equals(ENVELOPE_NAME)) {
			return new RedisDeliveredMessage({ ...delivery, body: envelope });
		}

		return new RedisDeliveredMessage({
			...delivery,
			body: respArray(fields),
			invalidFrame: { cause: new InvalidRedisEntryError(namesOf(fields)) },
		});
	}

	ack(): Promise<void> {
		return this.settlement.acknowledge(this.id);
	}

	extend(): Promise<Hold> {
		return this.settlement.extend(this);
	}

	nack(delayMs: number): Promise<Hold> {
		return this.settlement.handBack(this, delayMs);
	}

	park(frame: Bytes, signal: AbortSignal): Promise<Hold> {
		return this.settlement.park(this, frame, signal);
	}
}

function namesOf(fields: readonly Buffer[]): string[] {
	return fields.filter((_, index) => index % 2 === 0).map(String);
}
