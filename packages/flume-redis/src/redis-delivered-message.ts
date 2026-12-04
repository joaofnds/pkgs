import { Bytes, DeliveredMessage, Topic } from "@joaofnds/flume";
import { InvalidRedisEntryError } from "./invalid-redis-entry-error";
import { ENVELOPE_FIELD } from "./redis-keys";
import { SettlementNotBuiltError } from "./settlement-not-built-error";

type Acknowledge = (id: string) => Promise<void>;

export class RedisDeliveredMessage implements DeliveredMessage {
	readonly deliveryCount = 1;

	private constructor(
		readonly topic: Topic,
		readonly id: string,
		readonly body: Bytes,
		private readonly acknowledge: Acknowledge,
		readonly invalidFrame?: DeliveredMessage["invalidFrame"],
	) {}

	static read(entry: {
		topic: Topic;
		id: string;
		fields: Record<string, unknown>;
		acknowledge: Acknowledge;
	}): RedisDeliveredMessage {
		const envelope = entry.fields[ENVELOPE_FIELD];
		const names = Object.keys(entry.fields);
		if (envelope instanceof Uint8Array && names.length === 1)
			return new RedisDeliveredMessage(
				entry.topic,
				entry.id,
				envelope,
				entry.acknowledge,
			);

		return new RedisDeliveredMessage(
			entry.topic,
			entry.id,
			new Uint8Array(),
			entry.acknowledge,
			{ format: "redis-fields", cause: new InvalidRedisEntryError(names) },
		);
	}

	ack(): Promise<void> {
		return this.acknowledge(this.id);
	}

	async nack(): Promise<void> {
		throw new SettlementNotBuiltError("hand-back");
	}

	async park(): Promise<void> {
		throw new SettlementNotBuiltError("park");
	}
}
