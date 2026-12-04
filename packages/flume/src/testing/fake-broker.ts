import { DeliveryMode } from "../domain/delivery-mode";
import { EventId } from "../domain/event-id";
import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import {
	activateConsumer,
	Broker,
	DeliveredMessage,
	PreparedConsumer,
	RunningConsumer,
} from "../ports/consumer";
import { ConsumerLifetime } from "../ports/consumer-lifetime";
import {
	PublishRefusedCause,
	PublishRefusedError,
} from "../ports/publish-refused-error";
import {
	PublishRejectedCause,
	PublishRejectedError,
} from "../ports/publish-rejected-error";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import {
	DeliverySession,
	FakeDeliveredMessage,
} from "./fake-delivered-message";
import { FakeGroup, GroupMember, ReadyDelivery } from "./fake-group";
import { HeldPublish } from "./held-publish";
import { PublishedMessage } from "./published-message";

export class FakeBroker implements Broker {
	readonly lifetime = new ConsumerLifetime();
	readonly published: PublishedMessage[] = [];
	readonly heldPublishes: HeldPublish[] = [];
	private readonly heldCountWaiters: { count: number; reached: () => void }[] =
		[];
	private holding = false;
	private publishFailure?: (eventId: EventId) => Error;
	readonly deliveries: FakeDeliveredMessage[] = [];
	private readonly groups = new Map<string, FakeGroup>();
	private readonly idleWaiters: (() => void)[] = [];
	private callbacksRunning = 0;
	private sequence = 0;
	private ackError: unknown;

	constructor(private readonly instanceId = "fake-instance") {}

	failAcksWith(error: unknown): void {
		this.ackError = error;
	}

	refusePublishes(cause: PublishRefusedCause): void {
		this.publishFailure = (eventId) => new PublishRefusedError(cause, eventId);
	}

	rejectPublishes(cause: PublishRejectedCause): void {
		this.publishFailure = (eventId) => new PublishRejectedError(cause, eventId);
	}

	holdPublishes(): void {
		this.holding = true;
	}

	publishesHeld(count: number): Promise<void> {
		const reached = Promise.withResolvers<void>();
		this.heldCountWaiters.push({ count, reached: reached.resolve });
		this.wakeHeldCountWaiters();
		return reached.promise;
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (this.publishFailure) throw this.publishFailure(eventId);
		if (this.holding) await this.hold(new HeldPublish(topic, body));

		this.record(topic, body);
		this.route(topic, body);
	}

	private route(topic: Topic, body: Bytes): void {
		this.sequence += 1;
		const entry = { id: `${this.sequence}`, body };

		for (const group of this.groups.values())
			if (group.sub.topic.equals(topic)) group.offer(entry);
	}

	private record(destination: Topic | ParkingAddress, body: Bytes): void {
		this.published.push(new PublishedMessage(destination, body));
	}

	private hold(held: HeldPublish): Promise<void> {
		this.heldPublishes.push(held);
		this.wakeHeldCountWaiters();
		return held.settled;
	}

	private wakeHeldCountWaiters(): void {
		for (const waiter of [...this.heldCountWaiters]) {
			if (this.heldPublishes.length < waiter.count) continue;

			this.heldCountWaiters.splice(this.heldCountWaiters.indexOf(waiter), 1);
			waiter.reached();
		}
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(await this.prepare(sub, deliver));
	}

	async prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		const lifetime = new ConsumerLifetime("starting");
		let member: GroupMember | undefined;
		return {
			lifetime,
			activate: async () => {
				if (lifetime.state.status !== "starting")
					throw new Error("consumer cannot activate");

				member = this.group(sub).join((msg) => this.track(deliver, msg));
				lifetime.resume();
			},
			stop: async () => {
				if (member) this.group(sub).leave(member);

				lifetime.stop();
			},
		};
	}

	private group(sub: Subscription): FakeGroup {
		const existing = this.groups.get(sub.key());
		if (existing) return existing;

		const group = new FakeGroup(sub, (delivery, session) => {
			const msg = this.message(sub, delivery, session);
			this.deliveries.push(msg);
			return msg;
		});
		this.groups.set(sub.key(), group);
		return group;
	}

	idle(): Promise<void> {
		const idle = Promise.withResolvers<void>();
		this.idleWaiters.push(idle.resolve);
		this.wakeIdleWaiters();
		return idle.promise;
	}

	private async track(
		deliver: (msg: DeliveredMessage) => Promise<void>,
		msg: DeliveredMessage,
	): Promise<void> {
		this.callbacksRunning += 1;
		try {
			await deliver(msg);
		} finally {
			this.callbacksRunning -= 1;
			this.wakeIdleWaiters();
		}
	}

	private wakeIdleWaiters(): void {
		if (this.callbacksRunning > 0) return;

		for (const wake of this.idleWaiters.splice(0)) wake();
	}

	isConsuming(sub: Subscription): boolean {
		return this.groups.get(sub.key())?.latest() !== undefined;
	}

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): PublishedMessage[] {
		const key = (
			typeof destination === "string" ? new Topic(destination) : destination
		).key();
		return this.published.filter((m) => m.destination.key() === key);
	}

	async deliverFresh(
		sub: Subscription,
		message: { id: string; body: Bytes; topic?: Topic },
	): Promise<FakeDeliveredMessage> {
		return this.deliver(sub, { ...message, deliveryCount: 1 });
	}

	async redeliver(
		sub: Subscription,
		message: { id: string; body: Bytes; count: number; topic?: Topic },
	): Promise<FakeDeliveredMessage> {
		if (message.count <= 1)
			throw new FakeBrokerMisuseError("fresh-redelivery-count", sub.key());

		return this.deliver(sub, {
			id: message.id,
			body: message.body,
			topic: message.topic,
			deliveryCount: message.count,
		});
	}

	private async deliver(
		sub: Subscription,
		message: {
			id: string;
			body: Bytes;
			deliveryCount: number;
			topic?: Topic;
		},
	): Promise<FakeDeliveredMessage> {
		const group = this.groups.get(sub.key());
		if (!group)
			throw new FakeBrokerMisuseError("unregistered-consumer", sub.key());

		const member = group.latest();
		if (!member) throw new FakeBrokerMisuseError("stopped-consumer", sub.key());

		const delivered = this.message(
			sub,
			{ entry: message, deliveryCount: message.deliveryCount },
			{ isCurrent: () => !member.stopped, settle: () => {} },
			message.topic,
		);
		await member.deliver(delivered);
		return delivered;
	}

	private message(
		sub: Subscription,
		delivery: ReadyDelivery,
		session: DeliverySession,
		topic = sub.topic,
	): FakeDeliveredMessage {
		const instanceId =
			sub.delivery === DeliveryMode.Broadcast ? this.instanceId : undefined;
		const delivered = new FakeDeliveredMessage(
			topic,
			delivery.entry.id,
			delivery.entry.body,
			delivery.deliveryCount,
			instanceId,
			{
				...session,
				publish: async (destination, frame) => {
					if (!destination.equals(sub.parkingAddress(instanceId)))
						throw new FakeBrokerMisuseError(
							"foreign-parking-destination",
							sub.name,
						);

					this.record(destination, frame);
				},
			},
		);
		if (this.ackError !== undefined) delivered.failAckWith(this.ackError);

		return delivered;
	}
}
