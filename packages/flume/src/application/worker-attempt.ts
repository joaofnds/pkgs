import { DeadLetter, ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { DropCause } from "../domain/drop-cause";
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
import { pause } from "../mechanism/pause";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { DeliveredMessage, Hold } from "../ports/consumer";
import { DeliveryStage } from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { Random } from "../ports/random";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { acknowledge } from "./acknowledge";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { GoverningTerms } from "./governing-terms";
import { AttemptReport, GuardedProbe } from "./guarded-probe";
import { HandlerRun } from "./handler-run";
import { LeaseExtender } from "./lease-extender";
import { TopicRetention } from "./topic-retention";

const CUT = Symbol("cut");

export class WorkerAttempt {
	private instanceId?: string;
	private invoked = false;
	private permanent = false;
	private cut = false;
	private stage: DeliveryStage = "delivery";
	private attempt: number;
	private readonly sub: Subscription;
	private readonly terms: GoverningTerms;
	private readonly msg: DeliveredMessage;
	private readonly signal: AbortSignal;
	private readonly cutoff: AbortSignal;
	private readonly lastCopy: () => DeliveredMessage;
	private readonly dropped: () => void;
	private readonly codec: Codec;
	private readonly clock: Clock;
	private readonly probe: GuardedProbe;
	private readonly random: Random;
	private readonly retention: TopicRetention;
	private readonly extension: LeaseExtender;

	constructor(
		private readonly delivery: AttemptDelivery,
		private readonly services: AttemptServices,
	) {
		this.sub = delivery.sub;
		this.terms = delivery.terms;
		this.msg = delivery.msg;
		this.signal = delivery.signal;
		this.cutoff = delivery.cutoff;
		this.lastCopy = delivery.lastCopy;
		this.dropped = delivery.dropped;
		this.codec = services.codec;
		this.clock = services.clock;
		this.probe = services.probe;
		this.random = services.random;
		this.retention = services.retention;
		this.attempt = delivery.msg.deliveryCount;
		this.extension = new LeaseExtender({
			lastCopy: this.lastCopy,
			lease: this.terms,
			clock: this.clock,
			refused: (error) =>
				this.probe.settlementFailed(this.report, error, "extend"),
		});
	}

	private get report(): AttemptReport {
		return { sub: this.sub, msg: this.msg, handlerInvoked: this.invoked };
	}

	async process(): Promise<void> {
		const { msg } = this;

		try {
			this.instanceId = msg.instanceId;
			this.validateRoute();
		} catch (error) {
			this.probe.failed(this.report, error, "delivery");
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
		if (await this.ack()) this.probe.handled(this.report, timing);
	}

	private async invoke(envelope: Envelope): Promise<ProcessingTiming> {
		const { msg } = this;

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
		const start = this.clock.monotonicNow();
		const run = new HandlerRun(this.delivery, this.services, this.extension);

		try {
			await this.handle(event, run.signal);
		} catch (error) {
			if (this.cut) throw error;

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

	private async handle(event: Event, signal: AbortSignal): Promise<void> {
		const cut = Promise.withResolvers<typeof CUT>();
		const onCut = () => cut.resolve(CUT);

		this.cutoff.addEventListener("abort", onCut, { once: true });
		const handling = Promise.try(() =>
			this.sub.handler.handle(event, Object.freeze({ signal })),
		);

		try {
			if ((await Promise.race([handling, cut.promise])) !== CUT) return;
		} finally {
			this.cutoff.removeEventListener("abort", onCut);
		}

		this.cut = true;
		if (this.sub.delivery === DeliveryMode.Competing)
			this.reportLateSuccess(handling);
		throw this.cutoff.reason;
	}

	private reportLateSuccess(handling: Promise<void>): void {
		handling.then(
			() =>
				this.probe.ackFailed(
					this.report,
					new SettlementUnconfirmedError(this.cutoff.reason),
				),
			() => {},
		);
	}

	private async attemptFailed(
		error: unknown,
		envelope: Envelope,
	): Promise<void> {
		if (this.cut) return this.release(error);

		if (this.stage === "decode") return this.parkOrDropUnreadable(error);

		if (this.stage === "admission") {
			this.probe.failed(this.report, error, this.stage);
			throw error;
		}

		if (this.permanent) {
			this.probe.failed(this.report, error, this.stage);
			return this.parkOrDrop({ cause: "permanent-failure" });
		}

		if (this.terms.retry.exhaustedBy(this.attempt)) {
			this.probe.failed(this.report, error, this.stage);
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
			this.probe.failed(this.report, error, this.stage);
			return this.parkOrDrop({ cause: "retention-deadline" });
		}

		if (this.sub.delivery === DeliveryMode.Broadcast)
			return this.retryInPlace(error, delayMs, envelope);

		return this.fail(error, delayMs);
	}

	private async release(cause: unknown): Promise<void> {
		if (this.sub.delivery === DeliveryMode.Broadcast) {
			this.probe.failed(this.report, cause, this.stage);
			return this.drop("stopped");
		}

		return this.fail(cause);
	}

	private async retryInPlace(
		error: unknown,
		delayMs: number,
		envelope: Envelope,
	): Promise<void> {
		this.probe.failed(this.report, error, this.stage);
		await this.holdFor(delayMs);
		if (this.cutoff.aborted) return this.drop("stopped");

		this.attempt += 1;

		return this.run(envelope);
	}

	private async holdFor(delayMs: number): Promise<void> {
		this.extension.hold();
		try {
			await pause(delayMs, {
				clock: this.clock,
				signals: [this.signal, this.cutoff],
			});
		} finally {
			this.extension.release();
		}
	}

	private async parkOrDropUnreadable(error: unknown): Promise<void> {
		const { msg } = this;

		this.probe.failed(this.report, error, this.stage);

		return this.parkOrDrop({
			cause:
				error instanceof UnsupportedEnvelopeVersionError
					? "unsupported-envelope-version"
					: "invalid-envelope",
			brokerId: msg.id,
		});
	}

	private async fail(error: unknown, delayMs?: number): Promise<void> {
		const { msg } = this;
		try {
			this.assertCanSettle();
			await msg.nack(delayMs);
		} catch (cause) {
			this.probe.settlementFailed(this.report, cause, "nack");
			throw cause;
		} finally {
			this.probe.failed(this.report, error, this.stage);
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
			this.probe.parkFailed(this.report, error);
			throw error;
		}
		if (hold === "held") this.probe.parked(this.report, source.cause);
	}

	private async drop(cause: DropCause): Promise<void> {
		if (!(await this.ack())) return;

		this.dropped();
		this.probe.dropped(this.report, cause);
	}

	private async parkExtended(
		destination: ParkingAddress,
		frame: Bytes,
	): Promise<Hold> {
		this.extension.hold();
		try {
			return await this.msg.park(
				destination,
				frame,
				AbortSignal.any([this.signal, this.cutoff]),
			);
		} finally {
			this.extension.release();
		}
	}

	private async ack(): Promise<boolean> {
		try {
			this.assertCanSettle();
			await acknowledge(this.lastCopy, {
				leaseMs: this.terms.leaseMs,
				clock: this.clock,
				random: this.random,
				signals: [this.signal, this.cutoff],
			});

			return true;
		} catch (error) {
			this.probe.ackFailed(this.report, error);
			return false;
		}
	}

	private assertCanInvoke(): void {
		this.stage = "admission";
		this.signal.throwIfAborted();

		this.cutoff.throwIfAborted();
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
