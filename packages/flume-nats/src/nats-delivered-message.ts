import {
	Bytes,
	DeliveredMessage,
	DeliveryRoute,
	Hold,
	ParkingAddress,
	SettlementUnconfirmedError,
	Topic,
} from "@joaofnds/flume";
import { parkMessageId } from "./nats-names";

const NANOS_PER_MS = 1_000_000n;

export interface JetStreamDelivery {
	readonly seq: number;
	readonly data: Uint8Array;
	readonly info: { readonly deliveryCount: number };
	readonly timestampNanos: bigint;
	working(): void;
	nak(millis?: number): void;
	ackAck(): Promise<boolean>;
}

/** Stores a dead letter on its parking subject and resolves once the server confirmed it stored. */
export interface ParkingPublisher {
	publish(
		destination: ParkingAddress,
		frame: Bytes,
		messageId: string,
	): Promise<void>;
}

/** How long a delivery's holder may still settle it, and how the holder extends that. */
export interface Lease {
	fenced(): boolean;
	renew(send: () => void): Promise<void>;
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

	constructor(delivery: NatsDelivery) {
		const { msg } = delivery;
		this.topic = delivery.topic;
		this.route = delivery.route;
		this.instanceId = delivery.instanceId;
		this.msg = msg;
		this.lease = delivery.lease;
		this.parking = delivery.parking;
		this.id = String(msg.seq);
		this.body = msg.data;
		this.deliveryCount = msg.info.deliveryCount;
		this.storedAtMs = Number(msg.timestampNanos / NANOS_PER_MS);
	}

	async ack(): Promise<void> {
		if (!(await this.msg.ackAck())) throw new SettlementUnconfirmedError();
	}

	async extend(): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		await this.lease.renew(() => this.msg.working());
		return "held";
	}

	async nack(delayMs?: number): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		this.msg.nak(delayMs);
		return "held";
	}

	async park(destination: ParkingAddress, frame: Bytes): Promise<Hold> {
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
		await this.ack();
		return "held";
	}
}
