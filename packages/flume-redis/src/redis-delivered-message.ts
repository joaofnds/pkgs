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
	readonly storedAtMs: number;

	private constructor(
		readonly topic: Topic,
		readonly route: DeliveryRoute,
		readonly id: string,
		readonly deliveryCount: number,
		readonly body: Bytes,
		private readonly settlement: Settlement,
		readonly invalidFrame?: DeliveredMessage["invalidFrame"],
	) {
		this.storedAtMs = Number(id.slice(0, id.indexOf("-")));
	}

	static read(entry: {
		topic: Topic;
		route: DeliveryRoute;
		id: string;
		fields: Record<string, unknown>;
		deliveryCount: number;
		settlement: Settlement;
	}): RedisDeliveredMessage {
		const envelope = entry.fields[ENVELOPE_FIELD];
		const names = Object.keys(entry.fields);
		if (envelope instanceof Uint8Array && names.length === 1)
			return new RedisDeliveredMessage(
				entry.topic,
				entry.route,
				entry.id,
				entry.deliveryCount,
				envelope,
				entry.settlement,
			);

		return new RedisDeliveredMessage(
			entry.topic,
			entry.route,
			entry.id,
			entry.deliveryCount,
			new Uint8Array(),
			entry.settlement,
			{ format: "redis-fields", cause: new InvalidRedisEntryError(names) },
		);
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
