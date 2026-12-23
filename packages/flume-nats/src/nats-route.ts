import {
	ConsumerTerms,
	DeliveryMode,
	DeliveryRoute,
	FlumeInstance,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { DeliveryLease } from "./delivery-lease";
import { NatsConnectionState } from "./nats-connection-state";
import {
	JetStreamDelivery,
	NatsDeliveredMessage,
	Parking,
	ParkingPublisher,
} from "./nats-delivered-message";
import { positionName, pullSubject } from "./nats-names";
import { PullBackoff } from "./pull-backoff";
import { pullExpiryMs } from "./pull-expiry";
import { classifyPullError } from "./pull-failure";
import { Pull, PullSource, Route } from "./pull-source";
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
	readonly backoff: PullBackoff;
	private readonly source: PullSource;
	private readonly position: {
		readonly stream: string;
		readonly consumer: string;
	};
	private readonly parking: Parking;
	private readonly unsettled = () => this.context.unsettled(this);
	private lookup?: Promise<TopologyLostError | undefined>;

	constructor(
		private readonly name: DeliveryRoute,
		{ source, stream }: Route,
		private readonly context: RouteContext,
	) {
		const { sub, terms, instance, parking } = context;
		const { clock, random } = instance;

		this.source = source;
		this.position = { stream, consumer: positionName(sub, instance.id) };
		this.parking = { subscription: sub, source: stream, publisher: parking };
		this.backoff = new PullBackoff({ clock, random, terms });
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

	loss(): Promise<TopologyLostError | undefined> {
		this.lookup ??= this.lookUp().finally(() => {
			this.lookup = undefined;
		});

		return this.lookup;
	}

	private async lookUp(): Promise<TopologyLostError | undefined> {
		try {
			await this.source.lookup();
		} catch (cause) {
			if (classifyPullError(cause) === "lost")
				return new TopologyLostError({ lost: ["messages"], cause });
		}

		return undefined;
	}
}
