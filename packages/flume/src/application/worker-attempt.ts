import { validateAddressPart } from "../domain/address-part";
import { DeadLetter, ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Event } from "../domain/event";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
import { PermanentFailure } from "../domain/permanent-failure";
import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
import { finishHandler } from "../ports/delivery-execution";
import { DeliveryStage } from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { systemRecoveryTime } from "../ports/recovery/recovery-time";
import { RetryDelayPolicy } from "../ports/recovery/retry-delay-policy";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { Envelope } from "./envelope";
import { GuardedProbe } from "./guarded-probe";

export class WorkerAttempt {
	private readonly signal: AbortSignal;
	private instanceId?: string;
	private invoked = false;
	private permanent = false;
	private stage: DeliveryStage = "delivery";
	constructor(
		private readonly sub: Subscription,
		private readonly msg: DeliveredMessage,
		binding: AbortSignal,
		private readonly codec: Codec,
		private readonly clock: Clock,
		private readonly probe: GuardedProbe,
		private readonly retry: RetryDelayPolicy,
	) {
		this.signal = msg.execution
			? AbortSignal.any([binding, msg.execution.signal])
			: binding;
	}
	async process(): Promise<void> {
		const { msg, sub } = this;
		try {
			this.instanceId = msg.instanceId;
			this.validateRoute();
		} catch (error) {
			this.probe.failed(sub, msg, error, "delivery", false);
			throw error;
		}
		if (!Number.isSafeInteger(msg.deliveryCount) || msg.deliveryCount < 1)
			return this.fail(
				new InvalidDeliveryError("count", "a positive safe integer"),
			);

		if (msg.disposition) {
			this.assertCanInvoke();
			const next = await msg.disposition.begin();
			switch (next) {
				case "held":
					this.probe.parkingHeld(sub, msg);
					return;
				case "resume-parking":
					this.assertCanSettle();
					try {
						await msg.disposition.resumeParking();
					} catch (error) {
						this.probe.settlementFailed(sub, msg, error, "park", false);
						throw error;
					}
					await this.ack();
					this.probe.deadLettered(sub, msg, false);
					return;
				case "settle":
					await this.ack();
					this.probe.deadLettered(sub, msg, false);
					return;
				case "invoke":
					break;
				default:
					throw new InvalidDeliveryError(
						"disposition",
						"a recognized parking decision",
					);
			}
		}

		let envelope: Envelope;
		this.stage = "envelope";
		try {
			if (msg.invalidFrame) throw msg.invalidFrame.cause;
			envelope = Envelope.parse(msg.body);
		} catch (error) {
			if (!msg.invalidFrame && !sub.retry.exhaustedBy(msg.deliveryCount))
				return this.fail(error);
			this.probe.failed(sub, msg, error, this.stage, this.invoked);
			const provenance = msg.provenance && {
				...msg.provenance,
				format: msg.invalidFrame?.format ?? ("native-body" as const),
			};
			return this.park({
				cause: "invalid-envelope",
				brokerId: msg.id,
				...(provenance && { provenance }),
			});
		}

		const eventId = envelope.id.key();
		if (sub.retry.exhaustedBy(msg.deliveryCount))
			return this.park({ cause: "attempts-exhausted", eventId });

		let timing: ProcessingTiming;
		try {
			timing = await this.invoke(envelope);
		} catch (error) {
			return this.attemptFailed(error, eventId);
		}
		await this.ack();
		this.probe.processed(sub, msg, timing);
	}

	private async invoke(envelope: Envelope): Promise<ProcessingTiming> {
		const { sub, msg } = this;
		this.assertCanInvoke();
		this.stage = "decode";
		const payload = this.codec.decode(envelope.payload);
		const event = new Event({
			topic: msg.topic,
			payload,
			id: envelope.id.key(),
			deliveryCount: msg.deliveryCount,
			dispatchedAt: new Date(envelope.dispatchedAt.getTime()),
		});
		const context = Object.freeze({ signal: this.signal });
		const start = sample(() => this.now());
		this.assertCanInvoke();
		this.stage = "handler";
		this.invoked = true;
		let result: Promise<void>;
		try {
			result = sub.handler.handle(event, context);
		} catch (error) {
			this.permanent = PermanentFailure.is(error);
			finishHandler(msg.execution);
			this.probe.handlerInvoked(sub, msg);
			throw error;
		}
		const measured = Promise.resolve(result).then(
			() => {
				const duration =
					start === undefined ? undefined : sample(() => this.now() - start);
				const latency = sample(
					() => this.clock.now().getTime() - envelope.dispatchedAt.getTime(),
				);
				finishHandler(msg.execution);
				return { handlerDurationMs: duration, endToEndLatencyMs: latency };
			},
			(error) => {
				this.permanent = PermanentFailure.is(error);
				finishHandler(msg.execution);
				throw error;
			},
		);
		queueMicrotask(() => this.probe.handlerInvoked(sub, msg));
		return measured;
	}

	private async attemptFailed(error: unknown, eventId: string): Promise<void> {
		if (this.stage === "admission") {
			this.probe.failed(this.sub, this.msg, error, this.stage, this.invoked);
			throw error;
		}
		if (this.permanent) {
			this.probe.failed(this.sub, this.msg, error, this.stage, true);
			return this.park({ cause: "permanent-failure", eventId });
		}
		return this.fail(error);
	}

	private async fail(error: unknown): Promise<void> {
		const { msg, sub } = this;
		try {
			const delayMs =
				this.stage === "delivery" || msg.retrySchedule === "native-idle"
					? undefined
					: this.retry.delay(
							sub.parkingTopic(this.instanceId).key(),
							msg.deliveryCount,
							error,
							(reason) =>
								this.probe.retryFallback(sub, reason, this.instanceId),
						);
			this.assertCanSettle();
			await msg.nack(delayMs);
		} catch (cause) {
			this.probe.settlementFailed(sub, msg, cause, "nack", this.invoked);
			throw cause;
		} finally {
			this.probe.failed(sub, msg, error, this.stage, this.invoked);
		}
	}
	private async park(source: ParkingSource): Promise<void> {
		const { msg, sub } = this;
		const destination = sub.parkingTopic(this.instanceId);
		try {
			const frame = new DeadLetter({
				body: msg.body,
				details: {
					source,
					destination: destination.key(),
					deliveryCount: msg.deliveryCount,
					parkedAt: this.clock.now(),
					handlerInvoked: this.invoked,
					...(source.cause !== "invalid-envelope" &&
						msg.replayId !== undefined && { replayId: msg.replayId }),
				},
			}).toBytes();
			this.assertCanSettle();
			await msg.park(destination, frame);
		} catch (error) {
			this.probe.settlementFailed(sub, msg, error, "park", this.invoked);
			throw error;
		}
		await this.ack();
		this.probe.deadLettered(sub, msg, this.invoked);
	}
	private async ack(): Promise<void> {
		try {
			this.assertCanSettle();
			await this.msg.ack();
		} catch (error) {
			this.probe.ackFailed(this.sub, this.msg, error, this.invoked);
			throw error;
		}
	}
	private now(): number {
		return (
			this.msg.execution?.now() ??
			this.clock.monotonicNow?.() ??
			systemRecoveryTime.now()
		);
	}
	private assertCanInvoke(): void {
		this.stage = "admission";
		this.signal.throwIfAborted();
		this.msg.execution?.assertCanInvoke();
	}
	private assertCanSettle(): void {
		try {
			finishHandler(this.msg.execution);
			this.signal.throwIfAborted();
			this.msg.execution?.assertCanSettle();
		} catch (cause) {
			throw new SettlementUnconfirmedError(cause);
		}
	}
	private validateRoute(): void {
		const { sub, msg, instanceId } = this;
		if (!sub.topic.equals(msg.topic)) {
			throw new InvalidDeliveryError("topic", "the subscription topic");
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
}

function sample(read: () => number): number | undefined {
	try {
		const value = read();
		return Number.isFinite(value) ? value : undefined;
	} catch {
		return undefined;
	}
}
