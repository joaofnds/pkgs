import { DeadLetter, ParkingCause, ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Envelope } from "../domain/envelope";
import { Event } from "../domain/event";
import { INSTANCE_ID_FORM, isInstanceId } from "../domain/instance-id";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
import { ParkingAddress } from "../domain/parking-address";
import { PermanentFailure } from "../domain/permanent-failure";
import { meetsRetentionDeadline } from "../domain/retention-deadline";
import { retryDelayMs } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { UnsupportedEnvelopeVersionError } from "../domain/unsupported-envelope-version-error";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { DeliveredMessage, Hold } from "../ports/consumer";
import { DeliveryStage } from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { Random } from "../ports/random";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { GoverningTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { HandlerRun } from "./handler-run";
import { LeaseExtender } from "./lease-extender";
import { TopicRetention } from "./topic-retention";

export class WorkerAttempt {
	private instanceId?: string;
	private invoked = false;
	private permanent = false;
	private stage: DeliveryStage = "delivery";
	private attempt: number;
	constructor(
		private readonly sub: Subscription,
		private readonly terms: GoverningTerms,
		private readonly msg: DeliveredMessage,
		private readonly signal: AbortSignal,
		private readonly dropped: () => void,
		private readonly codec: Codec,
		private readonly clock: Clock,
		private readonly probe: GuardedProbe,
		private readonly random: Random,
		private readonly retention: TopicRetention,
	) {
		this.attempt = msg.deliveryCount;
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
				new InvalidDeliveryError({
					field: "count",
					requirement: "a positive safe integer",
				}),
			);

		let envelope: Envelope;
		this.stage = "envelope";
		if (msg.invalidFrame)
			return this.parkOrDropUnreadable(msg.invalidFrame.cause);
		try {
			envelope = Envelope.parse(msg.body);
		} catch (error) {
			return this.parkOrDropUnreadable(error);
		}

		if (this.terms.retry.pastLimit(msg.deliveryCount))
			return this.parkOrDrop({ cause: "delivery-limit" });

		return this.run(envelope);
	}

	private async run(envelope: Envelope): Promise<void> {
		let timing: ProcessingTiming;
		try {
			timing = await this.invoke(envelope);
		} catch (error) {
			return this.attemptFailed(error, envelope);
		}
		if (await this.ack()) this.probe.processed(this.sub, this.msg, timing);
	}

	private async invoke(envelope: Envelope): Promise<ProcessingTiming> {
		const { sub, msg } = this;
		this.assertCanInvoke();
		this.stage = "decode";
		const payload = this.codec.decode(envelope.payload);
		const event = new Event({
			topic: msg.topic,
			payload,
			id: envelope.id.value,
			producer: envelope.id.producer,
			deliveryCount: this.attempt,
			dispatchedAt: new Date(envelope.dispatchedAt.getTime()),
		});
		this.assertCanInvoke();
		this.stage = "handler";
		this.invoked = true;
		this.probe.handlerInvoked(sub, msg);
		const start = this.clock.monotonicNow();
		const run = new HandlerRun(
			sub,
			this.terms,
			msg,
			this.signal,
			this.clock,
			this.probe,
		);
		try {
			await sub.handler.handle(event, Object.freeze({ signal: run.signal }));
		} catch (error) {
			run.throwIfPastDeadline();
			this.permanent = error instanceof PermanentFailure;
			throw error;
		} finally {
			run.end();
		}
		run.throwIfPastDeadline();

		return {
			handlerDurationMs: this.clock.monotonicNow() - start,
			endToEndLatencyMs:
				this.clock.now().getTime() - envelope.dispatchedAt.getTime(),
		};
	}

	private async attemptFailed(
		error: unknown,
		envelope: Envelope,
	): Promise<void> {
		if (this.stage === "decode") return this.parkOrDropUnreadable(error);
		if (this.stage === "admission") {
			this.probe.failed(this.sub, this.msg, error, this.stage, this.invoked);
			throw error;
		}
		if (this.permanent) {
			this.probe.failed(this.sub, this.msg, error, this.stage, true);
			return this.parkOrDrop({ cause: "permanent-failure" });
		}
		if (this.terms.retry.exhaustedBy(this.attempt)) {
			this.probe.failed(this.sub, this.msg, error, this.stage, true);
			return this.parkOrDrop({ cause: "exhausted" });
		}

		const delayMs = retryDelayMs({
			deliveryCount: this.attempt,
			leaseMs: this.terms.leaseMs,
			jitter: this.random.fraction(),
		});
		if (
			meetsRetentionDeadline({
				remainingMs: this.retention.remainingMs(this.msg),
				retryDelayMs: delayMs,
				leaseMs: this.terms.leaseMs,
			})
		) {
			this.probe.failed(this.sub, this.msg, error, this.stage, true);
			return this.parkOrDrop({ cause: "retention-deadline" });
		}

		if (this.sub.delivery === DeliveryMode.Broadcast)
			return this.retryInPlace(error, delayMs, envelope);

		return this.fail(error, delayMs);
	}

	private async retryInPlace(
		error: unknown,
		delayMs: number,
		envelope: Envelope,
	): Promise<void> {
		this.probe.failed(this.sub, this.msg, error, this.stage, true);
		await this.holdFor(delayMs);
		this.attempt += 1;

		return this.run(envelope);
	}

	private async holdFor(delayMs: number): Promise<void> {
		const extension = new LeaseExtender(
			this.sub,
			this.terms,
			this.msg,
			this.clock,
			this.probe,
			true,
		);
		try {
			await new Promise<void>((resolve) => {
				const wake = () => {
					cancel();
					this.signal.removeEventListener("abort", wake);
					resolve();
				};
				const cancel = this.clock.after(delayMs, wake);
				this.signal.addEventListener("abort", wake, { once: true });
				if (this.signal.aborted) wake();
			});
		} finally {
			extension.stop();
		}
	}

	private async parkOrDropUnreadable(error: unknown): Promise<void> {
		const { msg, sub } = this;
		this.probe.failed(sub, msg, error, this.stage, this.invoked);
		const provenance = msg.provenance && {
			...msg.provenance,
			format: msg.invalidFrame?.format ?? ("native-body" as const),
		};

		return this.parkOrDrop({
			cause:
				error instanceof UnsupportedEnvelopeVersionError
					? "unsupported-envelope-version"
					: "invalid-envelope",
			brokerId: msg.id,
			...(provenance && { provenance }),
		});
	}

	private async fail(error: unknown, delayMs?: number): Promise<void> {
		const { msg, sub } = this;
		try {
			this.assertCanSettle();
			await msg.nack(delayMs);
		} catch (cause) {
			this.probe.settlementFailed(sub, msg, cause, "nack", this.invoked);
			throw cause;
		} finally {
			this.probe.failed(sub, msg, error, this.stage, this.invoked);
		}
	}
	private async parkOrDrop(source: ParkingSource): Promise<void> {
		if (this.sub.delivery === DeliveryMode.Broadcast)
			return this.drop(source.cause);

		const { msg, sub } = this;
		const destination = sub.parkingAddress();
		let hold: Hold;
		try {
			const frame = new DeadLetter({
				body: msg.body,
				details: {
					source,
					destination,
					deliveryCount: msg.deliveryCount,
					parkedAt: this.clock.now(),
				},
			}).toBytes();
			this.assertCanSettle();
			hold = await this.parkExtended(destination, frame);
		} catch (error) {
			this.probe.parkFailed(sub, msg, error, this.invoked);
			throw error;
		}
		if (hold === "held")
			this.probe.parked(sub, msg, source.cause, this.invoked);
	}
	private async drop(cause: ParkingCause): Promise<void> {
		if (!(await this.ack())) return;

		this.dropped();
		this.probe.dropped(this.sub, this.msg, cause, this.invoked);
	}
	private async parkExtended(
		destination: ParkingAddress,
		frame: Bytes,
	): Promise<Hold> {
		const extension = new LeaseExtender(
			this.sub,
			this.terms,
			this.msg,
			this.clock,
			this.probe,
			this.invoked,
		);
		try {
			return await this.msg.park(destination, frame);
		} finally {
			extension.stop();
		}
	}
	private async ack(): Promise<boolean> {
		try {
			this.assertCanSettle();
			await this.msg.ack();
			return true;
		} catch (error) {
			this.probe.ackFailed(this.sub, this.msg, error, this.invoked);
			return false;
		}
	}
	private assertCanInvoke(): void {
		this.stage = "admission";
		this.signal.throwIfAborted();
	}
	private assertCanSettle(): void {
		try {
			this.signal.throwIfAborted();
		} catch (cause) {
			throw new SettlementUnconfirmedError(cause);
		}
	}
	private validateRoute(): void {
		const { sub, msg, instanceId } = this;
		if (!sub.topic.equals(msg.topic)) {
			throw new InvalidDeliveryError({
				field: "topic",
				requirement: "the subscription topic",
			});
		}
		if (
			(sub.delivery === DeliveryMode.Broadcast) !==
			(instanceId !== undefined)
		) {
			throw new InvalidDeliveryError({
				field: "instanceId",
				requirement: "present exactly for broadcast deliveries",
			});
		}
		if (instanceId !== undefined && !isInstanceId(instanceId))
			throw new InvalidDeliveryError({
				field: "instanceId",
				requirement: INSTANCE_ID_FORM,
			});
	}
}
