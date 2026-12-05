import { Bytes, DeliveredMessage, Hold, Topic } from "@joaofnds/flume";
import { InvalidRedisEntryError } from "./invalid-redis-entry-error";
import { ENVELOPE_FIELD } from "./redis-keys";
import { SettlementNotBuiltError } from "./settlement-not-built-error";

/** A held delivery's id, and its delivery count as this holder claimed it. */
export interface HeldEntry {
	readonly id: string;
	readonly deliveryCount: number;
}

interface Settlement {
	readonly acknowledge: (id: string) => Promise<void>;
	readonly extend: (entry: HeldEntry) => Promise<Hold>;
	readonly handBack: (entry: HeldEntry, delayMs?: number) => Promise<Hold>;
}

export class RedisDeliveredMessage implements DeliveredMessage {
	private constructor(
		readonly topic: Topic,
		readonly id: string,
		readonly deliveryCount: number,
		readonly body: Bytes,
		private readonly settlement: Settlement,
		readonly invalidFrame?: DeliveredMessage["invalidFrame"],
	) {}

	static read(entry: {
		topic: Topic;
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
				entry.id,
				entry.deliveryCount,
				envelope,
				entry.settlement,
			);

		return new RedisDeliveredMessage(
			entry.topic,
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

	async park(): Promise<Hold> {
		throw new SettlementNotBuiltError("park");
	}
}
