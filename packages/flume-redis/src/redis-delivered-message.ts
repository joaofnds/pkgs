import {
	Bytes,
	DeliveredMessage,
	DeliveryRoute,
	Hold,
	Topic,
} from "@joaofnds/flume";
import { InvalidRedisEntryError } from "./invalid-redis-entry-error";
import { ENVELOPE_FIELD } from "./redis-keys";
import { respArray } from "./resp-array";
import { StreamId } from "./stream-id";

export interface HeldEntry {
	readonly id: string;
	readonly deliveryCount: number;
}

export interface Settlement {
	acknowledge(id: string): Promise<void>;
	extend(entry: HeldEntry): Promise<Hold>;
	handBack(entry: HeldEntry, delayMs?: number): Promise<Hold>;
	park(entry: HeldEntry, frame: Bytes): Promise<Hold>;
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
		readonly fields: Readonly<Record<string, Buffer>>;
		readonly deliveryCount: number;
		readonly settlement: Settlement;
		readonly instanceId?: string;
	}): RedisDeliveredMessage {
		const { fields, ...delivery } = entry;
		const envelope = fields[ENVELOPE_FIELD];
		const names = Object.keys(fields);
		if (envelope !== undefined && names.length === 1)
			return new RedisDeliveredMessage({ ...delivery, body: envelope });

		const strings = names.flatMap((name) => [Buffer.from(name), fields[name]]);

		return new RedisDeliveredMessage({
			...delivery,
			body: respArray(strings),
			invalidFrame: {
				cause: new InvalidRedisEntryError(names),
			},
		});
	}

	ack(): Promise<void> {
		return this.settlement.acknowledge(this.id);
	}

	extend(): Promise<Hold> {
		return this.settlement.extend(this);
	}

	nack(delayMs?: number): Promise<Hold> {
		return this.settlement.handBack(this, delayMs);
	}

	park(frame: Bytes): Promise<Hold> {
		return this.settlement.park(this, frame);
	}
}
