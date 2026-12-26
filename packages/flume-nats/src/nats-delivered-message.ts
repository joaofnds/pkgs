import { Bytes, Topic } from "@joaofnds/flume";
import {
	DeliveredMessage,
	DeliveryRoute,
	Hold,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

import { parkMessageId } from "./nats-names";

const NANOS_PER_MS = 1_000_000n;

export interface JetStreamDelivery {
	readonly seq: number;
	readonly data: Uint8Array;
	readonly info: { readonly deliveryCount: number };
	readonly timestampNanos: bigint;
	/** Each settlement resolves once the server confirmed it, and rejects with `SettlementUnconfirmedError` when it never did. */
	extend(): Promise<void>;
	handBack(delayMs: number): Promise<void>;
	acknowledge(): Promise<void>;
}

export interface ParkingPublisher {
	publish(
		subscription: SubscriptionAddress,
		frame: Bytes,
		messageId: string,
		signal: AbortSignal,
	): Promise<void>;
}

export interface Lease {
	fenced(): boolean;
	renew(extend: () => Promise<void>): Promise<void>;
	acknowledge(send: () => Promise<void>, signal: AbortSignal): Promise<void>;
	handBack(send: () => Promise<void>): Promise<void>;
}

export interface Parking {
	readonly subscription: SubscriptionAddress;
	readonly source: string;
	readonly publisher: ParkingPublisher;
}

export interface NatsDelivery {
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly msg: JetStreamDelivery;
	readonly lease: Lease;
	readonly parking: Parking;
	readonly instanceId?: string;
	readonly unsettled: () => void;
}

export class NatsDeliveredMessage implements DeliveredMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;

	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	private readonly msg: JetStreamDelivery;
	private readonly lease: Lease;
	private readonly parking: Parking;
	private readonly unsettled: () => void;

	constructor(delivery: NatsDelivery) {
		this.topic = delivery.topic;
		this.route = delivery.route;
		this.instanceId = delivery.instanceId;
		this.msg = delivery.msg;
		this.lease = delivery.lease;
		this.parking = delivery.parking;
		this.unsettled = delivery.unsettled;
		this.id = String(delivery.msg.seq);
		this.body = delivery.msg.data;
		this.deliveryCount = delivery.msg.info.deliveryCount;
		this.storedAtServerMs = Number(delivery.msg.timestampNanos / NANOS_PER_MS);
	}

	async ack(): Promise<void> {
		await this.settle(() => this.msg.acknowledge());
	}

	async extend(): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		await this.lease.renew(() => this.settle(() => this.msg.extend()));

		return "held";
	}

	async nack(delayMs: number): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		await this.lease.handBack(() =>
			this.settle(() => this.msg.handBack(delayMs)),
		);

		return "held";
	}

	async park(frame: Bytes, signal: AbortSignal): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		const { subscription, source, publisher } = this.parking;

		await publisher.publish(
			subscription,
			frame,
			parkMessageId(subscription, {
				stream: source,
				sequence: this.msg.seq,
				storedAtServerMs: this.storedAtServerMs,
			}),
			signal,
		);
		await this.lease.acknowledge(() => this.ack(), signal);

		return "held";
	}

	private async settle(send: () => Promise<void>): Promise<void> {
		try {
			await send();
		} catch (cause) {
			this.unsettled();
			throw cause;
		}
	}
}
