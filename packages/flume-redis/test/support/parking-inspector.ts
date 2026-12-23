import { SubscriptionAddress } from "@joaofnds/flume";
import {
	DEAD_LETTER_FIELD,
	ENVELOPE_FIELD,
	groupName,
	parkingStreamKey,
	redriveStreamKey,
} from "../../src/redis-keys";
import { chargeOf } from "./charge-of";
import { RedisClient } from "./redis-client";
import { StreamInspector } from "./stream-inspector";
import { uniqueTopic } from "./unique-topic";

export class ParkingInspector {
	constructor(
		private readonly client: RedisClient,
		private readonly streams: StreamInspector,
	) {}

	/** Parks a dead letter `frame <id>` at each stream id. */
	async park(
		subscription: SubscriptionAddress,
		...ids: string[]
	): Promise<void> {
		for (const id of ids)
			await this.client.xAdd(parkingStreamKey(subscription), id, {
				[DEAD_LETTER_FIELD]: `frame ${id}`,
			});
	}

	async redrivable(...ids: string[]): Promise<SubscriptionAddress> {
		const charge = chargeOf(uniqueTopic());

		await this.client.xGroupCreate(
			redriveStreamKey(charge),
			groupName(charge),
			"0",
			{ MKSTREAM: true },
		);
		await this.park(charge, ...ids);

		return charge;
	}

	parkedIds(subscription: SubscriptionAddress): Promise<string[]> {
		return this.streams.ids(parkingStreamKey(subscription));
	}

	parkedFrames(
		subscription: SubscriptionAddress,
	): Promise<Record<string, Buffer>[]> {
		return this.streams.frames(parkingStreamKey(subscription));
	}

	redriven(
		subscription: SubscriptionAddress,
	): Promise<Record<string, string>[]> {
		return this.streams.messages(redriveStreamKey(subscription));
	}

	putOnRedrive(
		subscription: SubscriptionAddress,
		body: Uint8Array,
	): Promise<string> {
		return this.client.xAdd(redriveStreamKey(subscription), "*", {
			[ENVELOPE_FIELD]: Buffer.from(body),
		});
	}
}
