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
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { HeldPublish } from "./held-publish";
import { PublishedMessage } from "./published-message";

interface Registration {
	sub: Subscription;
	deliver: (msg: DeliveredMessage) => Promise<void>;
	stopped: boolean;
}

export class FakeBroker implements Broker {
	readonly lifetime = new ConsumerLifetime();
	readonly published: PublishedMessage[] = [];
	readonly heldPublishes: HeldPublish[] = [];
	private readonly heldCountWaiters: { count: number; reached: () => void }[] =
		[];
	private holding = false;
	private publishFailure?: (eventId: EventId) => Error;
	private readonly registrations = new Map<string, Registration>();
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
		const registration: Registration = { sub, deliver, stopped: false };
		return {
			lifetime,
			activate: async () => {
				if (lifetime.state.status !== "starting")
					throw new Error("consumer cannot activate");

				this.registrations.set(sub.key(), registration);
				lifetime.resume();
			},
			stop: async () => {
				registration.stopped = true;
				lifetime.stop();
			},
		};
	}

	isConsuming(sub: Subscription): boolean {
		const registration = this.registrations.get(sub.key());
		return registration !== undefined && !registration.stopped;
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
		const registration = this.registrations.get(sub.key());
		if (!registration)
			throw new FakeBrokerMisuseError("unregistered-consumer", sub.key());

		if (registration.stopped)
			throw new FakeBrokerMisuseError("stopped-consumer", sub.key());

		const instanceId =
			sub.delivery === DeliveryMode.Broadcast ? this.instanceId : undefined;
		const delivered = new FakeDeliveredMessage(
			message.topic ?? sub.topic,
			message.id,
			message.body,
			message.deliveryCount,
			instanceId,
			{
				isCurrent: () =>
					!registration.stopped &&
					registration === this.registrations.get(sub.key()),
				publish: async (destination, frame) => {
					if (!destination.equals(registration.sub.parkingAddress(instanceId)))
						throw new FakeBrokerMisuseError(
							"foreign-parking-destination",
							registration.sub.name,
						);

					this.record(destination, frame);
				},
			},
		);
		if (this.ackError !== undefined) {
			delivered.failAckWith(this.ackError);
		}

		await registration.deliver(delivered);
		return delivered;
	}
}
