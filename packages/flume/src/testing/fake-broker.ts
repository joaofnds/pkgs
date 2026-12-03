import { DeliveryMode } from "../domain/delivery-mode";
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
import { PublishOutcomeError } from "../ports/publish-outcome-error";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { PublishedMessage } from "./published-message";

interface Registration {
	sub: Subscription;
	deliver: (msg: DeliveredMessage) => Promise<void>;
	stopped: boolean;
}

export class FakeBroker implements Broker {
	readonly lifetime = new ConsumerLifetime();
	readonly published: PublishedMessage[] = [];
	private readonly registrations = new Map<string, Registration>();
	private ackError: unknown;

	constructor(private readonly instanceId = "fake-instance") {}

	failAcksWith(error: unknown): void {
		this.ackError = error;
	}

	async publish(topic: Topic, body: Bytes): Promise<void> {
		this.published.push(new PublishedMessage(topic, body));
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

	publishedTo(topic: Topic | string): PublishedMessage[] {
		const destination = typeof topic === "string" ? new Topic(topic) : topic;
		return this.published.filter((m) => m.topic.equals(destination));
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
					if (!destination.equals(registration.sub.parkingTopic(instanceId)))
						throw new PublishOutcomeError(
							"refused",
							new Error("parking destination differs from the subscription"),
						);

					await this.publish(destination, frame);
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
