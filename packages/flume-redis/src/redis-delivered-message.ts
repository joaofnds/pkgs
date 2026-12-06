import {
	Bytes,
	DeliveredMessage,
	DeliveryRoute,
	Hold,
	ParkingAddress,
	Topic,
} from "@joaofnds/flume";
import { InvalidRedisEntryError } from "./invalid-redis-entry-error";
import { ENVELOPE_FIELD } from "./redis-keys";

/** A held delivery's id, and its delivery count as this holder claimed it. */
export interface HeldEntry {
	readonly id: string;
	readonly deliveryCount: number;
}

interface Settlement {
	readonly acknowledge: (id: string) => Promise<void>;
	readonly extend: (entry: HeldEntry) => Promise<Hold>;
	readonly handBack: (entry: HeldEntry, delayMs?: number) => Promise<Hold>;
	readonly park: (
		entry: HeldEntry,
		destination: ParkingAddress,
		frame: Bytes,
	) => Promise<Hold>;
}

export class RedisDeliveredMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly id: string;
	readonly deliveryCount: number;
	readonly body: Bytes;
	readonly storedAtMs: number;
	readonly instanceId?: string;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	private readonly settlement: Settlement;

	private constructor(props: {
		topic: Topic;
		route: DeliveryRoute;
		id: string;
		deliveryCount: number;
		body: Bytes;
		settlement: Settlement;
		instanceId?: string;
		invalidFrame?: DeliveredMessage["invalidFrame"];
	}) {
		this.topic = props.topic;
		this.route = props.route;
		this.id = props.id;
		this.deliveryCount = props.deliveryCount;
		this.body = props.body;
		this.settlement = props.settlement;
		this.instanceId = props.instanceId;
		this.invalidFrame = props.invalidFrame;
		this.storedAtMs = Number(props.id.slice(0, props.id.indexOf("-")));
	}

	static read(entry: {
		topic: Topic;
		route: DeliveryRoute;
		id: string;
		fields: Record<string, unknown>;
		deliveryCount: number;
		settlement: Settlement;
		instanceId?: string;
	}): RedisDeliveredMessage {
		const { fields, ...delivery } = entry;
		const envelope = fields[ENVELOPE_FIELD];
		const names = Object.keys(fields);
		if (envelope instanceof Uint8Array && names.length === 1)
			return new RedisDeliveredMessage({ ...delivery, body: envelope });

		return new RedisDeliveredMessage({
			...delivery,
			body: new Uint8Array(),
			invalidFrame: {
				format: "redis-fields",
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

	park(destination: ParkingAddress, frame: Bytes): Promise<Hold> {
		return this.settlement.park(this, destination, frame);
	}
}
