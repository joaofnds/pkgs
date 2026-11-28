import { validateAddressPart } from "../domain/address-part";
import { DeadLetter, ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Event } from "../domain/event";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Consumer, DeliveredMessage, RunningConsumer } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { Publisher } from "../ports/publisher";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { DuplicateSubscriptionError } from "./duplicate-subscription-error";
import { Envelope } from "./envelope";
import { GuardedProbe } from "./guarded-probe";
import { WorkerAlreadyStartedError } from "./worker-already-started-error";
import { WorkerStopFailedError } from "./worker-stop-failed-error";

export class Worker {
	private readonly probe: Probe;
	private readonly subscriptions = new Map<string, Subscription>();
	private readonly running: {
		readonly sub: Subscription;
		readonly consumer: RunningConsumer;
	}[] = [];
	private started = false;

	constructor(
		private readonly consumer: Consumer,
		private readonly publisher: Publisher,
		private readonly codec: Codec,
		private readonly clock: Clock,
		probe: Probe,
	) {
		this.probe = new GuardedProbe(probe);
	}

	register(sub: Subscription): void {
		if (this.started) {
			throw new WorkerAlreadyStartedError();
		}
		if (sub.topic.parking !== undefined) {
			throw new InvalidFlumeConfigurationError(
				"subscription.topic",
				"a live topic",
			);
		}
		if (this.subscriptions.has(sub.key())) {
			throw new DuplicateSubscriptionError(sub.topic.name, sub.name);
		}
		this.subscriptions.set(sub.key(), sub);
	}

	async start(): Promise<void> {
		if (this.started) {
			throw new WorkerAlreadyStartedError();
		}
		this.started = true;
		for (const sub of this.subscriptions.values()) {
			const consumer = await this.consumer.consume(sub, (msg) =>
				this.process(sub, msg),
			);
			this.running.push({ sub, consumer });
		}
	}

	async stop(): Promise<void> {
		const results = await Promise.allSettled(
			this.running.splice(0).map(({ sub, consumer }) =>
				consumer.stop().catch((cause: unknown) => {
					throw new ConsumerStopFailedError({
						topic: sub.topic.name,
						subscription: sub.name,
						cause,
					});
				}),
			),
		);
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);

		if (failures.length > 0) {
			throw new WorkerStopFailedError(failures);
		}
	}

	private async process(
		sub: Subscription,
		msg: DeliveredMessage,
	): Promise<void> {
		try {
			this.validateDelivery(sub, msg);
		} catch (error) {
			await this.fail(sub, msg, error);
			return;
		}

		if (sub.retry.exhaustedBy(msg.deliveryCount)) {
			const topic = sub.parkingTopic(msg.instanceId);
			const deadLetter = new DeadLetter({
				body: msg.body,
				details: {
					source: this.parkingSource(msg),
					destination: topic.key(),
					deliveryCount: msg.deliveryCount,
					parkedAt: this.clock.now(),
				},
			});
			await this.publisher.publish(topic, deadLetter.toBytes());
			await this.ack(sub, msg);
			this.probe.deadLettered(sub, msg);
			return;
		}

		let timing: ProcessingTiming;
		try {
			timing = await this.attempt(sub, msg);
		} catch (error) {
			await this.fail(sub, msg, error);
			return;
		}

		await this.ack(sub, msg);
		this.probe.processed(sub, msg, timing);
	}

	private validateDelivery(sub: Subscription, msg: DeliveredMessage): void {
		if (!sub.topic.equals(msg.topic)) {
			throw new InvalidDeliveryError("topic", "the subscription topic");
		}
		if (!Number.isSafeInteger(msg.deliveryCount) || msg.deliveryCount < 1) {
			throw new InvalidDeliveryError("count", "a positive safe integer");
		}
		if (
			(sub.delivery === DeliveryMode.Broadcast) !==
			(msg.instanceId !== undefined)
		) {
			throw new InvalidDeliveryError(
				"instanceId",
				"present exactly for broadcast deliveries",
			);
		}
		if (msg.instanceId !== undefined)
			validateAddressPart(msg.instanceId, "delivery.instanceId");
	}

	private parkingSource(msg: DeliveredMessage): ParkingSource {
		try {
			return {
				cause: "attempts-exhausted",
				eventId: Envelope.parse(msg.body).id.key(),
			};
		} catch {
			return { cause: "invalid-envelope", brokerId: msg.id };
		}
	}

	private async fail(
		sub: Subscription,
		msg: DeliveredMessage,
		error: unknown,
	): Promise<void> {
		await msg.nack();
		this.probe.failed(sub, msg, error);
	}

	private async attempt(
		sub: Subscription,
		msg: DeliveredMessage,
	): Promise<ProcessingTiming> {
		const envelope = Envelope.parse(msg.body);
		const event = new Event({
			topic: msg.topic,
			payload: this.codec.decode(envelope.payload),
			id: envelope.id.key(),
			deliveryCount: msg.deliveryCount,
			dispatchedAt: envelope.dispatchedAt,
		});

		const start = this.clock.now();
		await sub.handler.handle(event);
		const end = this.clock.now();

		return {
			handlerDurationMs: end.getTime() - start.getTime(),
			endToEndLatencyMs: end.getTime() - envelope.dispatchedAt.getTime(),
		};
	}

	private async ack(sub: Subscription, msg: DeliveredMessage): Promise<void> {
		try {
			await msg.ack();
		} catch (error) {
			this.probe.ackFailed(sub, msg, error);
			throw error;
		}
	}
}
