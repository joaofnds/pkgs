import { DeliveryMode, TopologyLostError } from "@joaofnds/flume";
import {
	ConsumerTerms,
	DeliveryRoute,
	FlumeInstance,
	Subscription,
} from "@joaofnds/flume/adapter";

import { DeliveryLease } from "./delivery-lease";
import { NatsConnectionState } from "./nats-connection-state";
import {
	JetStreamDelivery,
	NatsDeliveredMessage,
	Parking,
	ParkingPublisher,
} from "./nats-delivered-message";
import { positionName, pullSubject } from "./nats-names";
import { pullExpiryMs } from "./pull-expiry";
import { classifyPullError } from "./pull-failure";
import { Pull, PulledStream, PullSource } from "./pull-source";
import { settlesDeliveryOf } from "./reply-delivery";
import { UnfencedLease } from "./unfenced-lease";

export interface RouteContext {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly connection: NatsConnectionState;
	readonly instance: FlumeInstance;
	readonly parking: ParkingPublisher;
	readonly unsettled: (route: NatsRoute) => void;
}

export class NatsRoute {
	private readonly source: PullSource;
	private readonly position: {
		readonly stream: string;
		readonly consumer: string;
	};
	private readonly parking: Parking;
	private readonly unsettled = () => this.context.unsettled(this);
	private lookingUp?: Promise<TopologyLostError | undefined>;

	constructor(
		private readonly name: DeliveryRoute,
		{ source, stream }: PulledStream,
		private readonly context: RouteContext,
	) {
		const { sub, instance, parking } = context;

		this.source = source;
		this.position = { stream, consumer: positionName(sub, instance.id) };
		this.parking = { subscription: sub, source: stream, publisher: parking };
	}

	needs(subject: string): boolean {
		return (
			subject === pullSubject(this.position) ||
			settlesDeliveryOf(this.position, subject)
		);
	}

	pull(batch: number): Pull {
		return this.source.pull({
			batch,
			expiresMs: pullExpiryMs(this.context.terms.leaseMs),
		});
	}

	delivered(msg: JetStreamDelivery, pulledAtMs: number): NatsDeliveredMessage {
		const { sub, terms, connection, instance } = this.context;
		const { clock, random } = instance;
		const broadcast = sub.delivery === DeliveryMode.Broadcast;
		const lease = new DeliveryLease({
			pulledAtMs,
			terms,
			clock,
			random,
			connection,
		});

		return new NatsDeliveredMessage({
			topic: sub.topic,
			route: this.name,
			msg,
			lease: broadcast ? new UnfencedLease(lease) : lease,
			parking: this.parking,
			instanceId: broadcast ? instance.id : undefined,
			unsettled: this.unsettled,
		});
	}

	maybeLoss(): Promise<TopologyLostError | undefined> {
		this.lookingUp ??= this.maybeLossFound().finally(() => {
			this.lookingUp = undefined;
		});
		return this.lookingUp;
	}

	private async maybeLossFound(): Promise<TopologyLostError | undefined> {
		try {
			await this.source.lookup();
		} catch (cause) {
			if (classifyPullError(cause) === "lost") {
				return new TopologyLostError({ lost: ["messages"], cause });
			}
		}

		return undefined;
	}
}
