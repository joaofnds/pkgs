import {
	Bytes,
	DeliveredMessage,
	DeliveryRoute,
	Hold,
	ParkingAddress,
	Topic,
} from "@joaofnds/flume";
import { parkMessageId } from "./nats-names";

const NANOS_PER_MS = 1_000_000n;

export interface JetStreamDelivery {
	readonly seq: number;
	readonly data: Uint8Array;
	readonly info: { readonly deliveryCount: number };
	readonly timestampNanos: bigint;
	/** Each settlement resolves once the server confirmed it, and rejects with `SettlementUnconfirmedError` when it never did. */
	extend(): Promise<void>;
	handBack(delayMs?: number): Promise<void>;
	acknowledge(): Promise<void>;
}

/** Stores a dead letter on its parking subject and resolves once the server confirmed it stored. */
export interface ParkingPublisher {
	publish(
		destination: ParkingAddress,
		frame: Bytes,
		messageId: string,
	): Promise<void>;
}

/** How long a delivery's holder may still settle it, and how often it sends each settlement. */
export interface Lease {
	fenced(): boolean;
	renew(extend: () => Promise<void>): Promise<void>;
	acknowledge(send: () => Promise<void>, signal: AbortSignal): Promise<void>;
	handBack(send: () => Promise<void>): Promise<void>;
}

export interface Parking {
	/** The stream the delivery came from, a topic's or a redrive route's. */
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
	/** Told of each settlement that failed. */
	readonly unsettled: () => void;
}

export class NatsDeliveredMessage implements DeliveredMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtMs: number;

	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	private readonly msg: JetStreamDelivery;
	private readonly lease: Lease;
	private readonly parking: Parking;
	private readonly unsettled: () => void;

	constructor(delivery: NatsDelivery) {
		const { msg } = delivery;
		this.topic = delivery.topic;
		this.route = delivery.route;
		this.instanceId = delivery.instanceId;
		this.msg = msg;
		this.lease = delivery.lease;
		this.parking = delivery.parking;
		this.unsettled = delivery.unsettled;
		this.id = String(msg.seq);
		this.body = msg.data;
		this.deliveryCount = msg.info.deliveryCount;
		this.storedAtMs = Number(msg.timestampNanos / NANOS_PER_MS);
	}

	async ack(): Promise<void> {
		await this.settle(() => this.msg.acknowledge());
	}

	async extend(): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		await this.lease.renew(() => this.settle(() => this.msg.extend()));
		return "held";
	}

	async nack(delayMs?: number): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		await this.lease.handBack(() =>
			this.settle(() => this.msg.handBack(delayMs)),
		);
		return "held";
	}

	async park(
		destination: ParkingAddress,
		frame: Bytes,
		signal: AbortSignal,
	): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		const { source, publisher } = this.parking;
		await publisher.publish(
			destination,
			frame,
			parkMessageId(destination, {
				stream: source,
				sequence: this.msg.seq,
				storedAtMs: this.storedAtMs,
			}),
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
