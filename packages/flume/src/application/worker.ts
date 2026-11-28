import { validateAddressPart } from "../domain/address-part";
import { DeadLetter, ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Event } from "../domain/event";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Consumer, DeliveredMessage } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { Publisher } from "../ports/publisher";
import { Envelope } from "./envelope";
import { GuardedProbe } from "./guarded-probe";
import { ConsumerEndPolicy, WorkerRun } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export class Worker {
	private readonly probe: GuardedProbe;
	private readonly run: WorkerRun;

	constructor(
		consumer: Consumer,
		private readonly publisher: Publisher,
		private readonly codec: Codec,
		private readonly clock: Clock,
		probe: Probe,
		onConsumerEnded?: ConsumerEndPolicy,
	) {
		this.probe = new GuardedProbe(probe);
		this.run = new WorkerRun(
			consumer,
			(sub, msg) => this.process(sub, msg),
			this.probe,
			onConsumerEnded,
		);
	}

	status() {
		return this.run.status();
	}

	get ended() {
		return this.run.ended;
	}

	register(sub: Subscription): SubscriptionHealth {
		return this.run.register(sub);
	}

	start(): Promise<void> {
		return this.run.start();
	}

	stop(): Promise<void> {
		return this.run.stop();
	}

	private async process(
		sub: Subscription,
		msg: DeliveredMessage,
	): Promise<void> {
		let instanceId: string | undefined;
		try {
			instanceId = msg.instanceId;
			this.validateDelivery(sub, msg, instanceId);
		} catch (error) {
			await this.fail(sub, msg, error);
			return;
		}

		if (sub.retry.exhaustedBy(msg.deliveryCount)) {
			const topic = sub.parkingTopic(instanceId);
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

	private validateDelivery(
		sub: Subscription,
		msg: DeliveredMessage,
		instanceId: string | undefined,
	): void {
		if (!sub.topic.equals(msg.topic)) {
			throw new InvalidDeliveryError("topic", "the subscription topic");
		}
		if (!Number.isSafeInteger(msg.deliveryCount) || msg.deliveryCount < 1) {
			throw new InvalidDeliveryError("count", "a positive safe integer");
		}
		if (
			(sub.delivery === DeliveryMode.Broadcast) !==
			(instanceId !== undefined)
		) {
			throw new InvalidDeliveryError(
				"instanceId",
				"present exactly for broadcast deliveries",
			);
		}
		if (sub.instanceId !== undefined && sub.instanceId !== instanceId)
			throw new InvalidDeliveryError(
				"instanceId",
				"the registered broadcast member",
			);
		if (instanceId !== undefined)
			validateAddressPart(instanceId, "delivery.instanceId");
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
