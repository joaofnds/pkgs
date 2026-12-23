import {
	Broker,
	BrokerFactory,
	Clock,
	Codec,
	DeliveredMessage,
	Flume,
	Random,
	Subscription,
} from "@joaofnds/flume";
import { wholeTimerDelay } from "@joaofnds/flume/testing";
import { IdleHandler } from "./idle-handler";
import {
	destinationId,
	destinationLabel,
	destinationOn,
	LedgerDestination,
} from "./ledger-destination";
import {
	EmissionRecord,
	emissionId,
	LedgerEmission,
	LedgerPublishOutcome,
} from "./ledger-emission";
import {
	LedgerCounts,
	LedgerObservation,
	NO_EVIDENCE,
} from "./ledger-evidence";
import {
	LedgerEvidenceError,
	LedgerEvidenceFailure,
} from "./ledger-evidence-error";
import { LedgerFault } from "./ledger-fault";
import {
	LedgerEmitOptions,
	LedgerInstance,
	LedgerSubscribeOptions,
	LedgerSubscription,
} from "./ledger-instance";
import { readLedgerPayload } from "./ledger-payload";
import { LedgerVerification } from "./ledger-verification";
import { LedgerWatch } from "./ledger-watch";
import { LostEventsError } from "./lost-events-error";
import { publishOutcomeOf } from "./publish-outcome-of";
import { ReusedKeyError } from "./reused-key-error";
import { SilentProbe } from "./silent-probe";
import { StoredEvent, StoredEvents } from "./stored-events";
import { tappedBroker } from "./tapped-broker";
import { UnresolvedEnrollmentError } from "./unresolved-enrollment-error";
import { UnwatchedTopicError } from "./unwatched-topic-error";

export class DeliveryLedger {
	private readonly emissions = new Map<string, EmissionRecord>();
	private readonly watches = new Map<string, LedgerWatch>();
	private readonly verifications = new Set<LedgerVerification>();
	private readonly losses = new Map<string, number>();
	private readonly clock: Clock;
	private readonly random: Random;
	private readonly storedEvents: StoredEvents;
	private fault?: LedgerFault;
	private violation?: LedgerEvidenceError;

	constructor(props: {
		clock: Clock;
		random: Random;
		storedEvents: StoredEvents;
	}) {
		this.clock = props.clock;
		this.random = props.random;
		this.storedEvents = props.storedEvents;
	}

	instance(props: {
		namespace: string;
		broker: BrokerFactory;
		codec: Codec;
	}): LedgerInstance {
		const flume = new Flume({
			namespace: props.namespace,
			broker: (instance) =>
				this.observeBroker(props.broker(instance), instance.id, props.codec),
			codec: props.codec,
			clock: this.clock,
			random: this.random,
			probe: new SilentProbe(),
		});

		return {
			flume,
			subscribe: (subscription, options = {}) =>
				this.subscribe(flume, subscription, options),
			emit: (emission, options = {}) => this.emit(flume, emission, options),
			reportedLosses: (destination) =>
				this.losses.get(
					destinationId({ ...destination, instanceId: flume.instanceId }),
				) ?? 0,
		};
	}

	outcome(emission: LedgerEmission): LedgerPublishOutcome | undefined {
		return this.emissions.get(emissionId(emission))?.outcome;
	}

	confirmedEvents(
		emissions: readonly LedgerEmission[],
	): ReadonlyMap<string, StoredEvent> {
		const confirmed = emissions
			.map((emission) => this.emissions.get(emissionId(emission)))
			.filter((recorded) => recorded !== undefined)
			.filter(({ outcome }) => outcome === "confirmed");

		return new Map(
			confirmed.map(({ key, topic, eventId }) => [key, { topic, eventId }]),
		);
	}

	/** Runs `run` while `fault` is under way. An event the broker holds unsettled at any moment of it may be delivered again, and once more after it. */
	async duringFault<T>(fault: LedgerFault, run: () => Promise<T>): Promise<T> {
		this.fault = fault;
		this.interruptEveryUnsettled(fault);
		if (fault.losesUnconfirmed)
			for (const emission of this.emissions.values()) emission.exposeToLoss();

		try {
			return await run();
		} finally {
			this.interruptEveryUnsettled(fault);
			this.fault = undefined;
		}
	}

	observe({ destination, key, kind, recordId }: LedgerObservation): void {
		this.entitled(destination, key)
			?.watch.evidenceOf(key)
			.record({ kind, recordId });
		this.changed();
	}

	counts(destination: LedgerDestination, key: string): LedgerCounts {
		const watch = this.watches.get(destinationId(destination));
		return watch?.counts(key) ?? NO_EVIDENCE;
	}

	/** Resolves once every stored event is complete at each destination owed it, within `within` ms. It first reads the broker again about each emit still unknown, except with `within` 0, which judges the evidence as it stands. */
	async verify(options: {
		readonly within: number;
		readonly quietFor?: number;
	}): Promise<void> {
		const within = wholeTimerDelay(options.within);
		const quietFor = wholeTimerDelay(options.quietFor ?? 0);

		if (quietFor > 0 && quietFor >= within)
			throw new RangeError(
				"a positive quiet window must fit inside the verification deadline",
			);

		if (within === 0) {
			const missing = this.missing();
			if (missing.size > 0) throw new LostEventsError(missing);

			return;
		}

		this.settleUnknownAgain();
		const verification = new LedgerVerification(
			this.clock,
			() => this.missing(),
			{ within, quietFor },
		);

		this.verifications.add(verification);
		try {
			await verification.result;
		} finally {
			this.verifications.delete(verification);
		}
	}

	private interruptEveryUnsettled(fault: LedgerFault): void {
		for (const watch of this.watches.values())
			watch.interruptEveryUnsettled(fault);
	}

	private subscribe(
		flume: Flume,
		{ topic, name }: LedgerSubscription,
		{ handler = new IdleHandler(), ...options }: LedgerSubscribeOptions,
	): LedgerDestination {
		const destination = destinationOn(
			{ topic, namespace: flume.namespace, subscription: name },
			{ delivery: options.delivery, instanceId: flume.instanceId },
		);
		const id = destinationId(destination);
		const watched = this.watches.has(id);

		if (!watched && this.awaitsOutcomeOn(topic))
			throw new UnresolvedEnrollmentError(destination);

		flume.on(topic, name, handler, options);
		if (!watched)
			this.watches.set(id, new LedgerWatch(destination, this.emissions.size));

		return Object.freeze(destination);
	}

	private awaitsOutcomeOn(topic: string): boolean {
		return [...this.emissions.values()].some(
			(emission) => emission.topic === topic && emission.unresolved,
		);
	}

	private async emit(
		flume: Flume,
		{ topic, key }: LedgerEmission,
		{
			payload = { ledgerTopic: topic, ledgerKey: key },
			classifyFailure = publishOutcomeOf,
		}: LedgerEmitOptions,
	): Promise<void> {
		const emission = this.recorded({ topic, key });

		try {
			await flume.emit(topic, payload, { id: emission.eventId });
			emission.settleAs("confirmed");
		} catch (error) {
			await this.settleFailed(emission, { error, classifyFailure });
			throw error;
		} finally {
			this.changed();
		}
	}

	private recorded({ topic, key }: LedgerEmission): EmissionRecord {
		const watched = [...this.watches.values()].some(
			({ destination }) => destination.topic === topic,
		);
		if (!watched) throw new UnwatchedTopicError(topic);

		const id = emissionId({ topic, key });
		if (this.emissions.has(id)) throw new ReusedKeyError({ topic, key });

		const emission = new EmissionRecord({
			topic,
			key,
			eventId: this.random.id(),
			order: this.emissions.size,
			mayBeLost: this.fault?.losesUnconfirmed ?? false,
		});

		this.emissions.set(id, emission);
		this.changed();

		return emission;
	}

	private async settleFailed(
		emission: EmissionRecord,
		{
			error,
			classifyFailure,
		}: { readonly error: unknown } & Required<
			Pick<LedgerEmitOptions, "classifyFailure">
		>,
	): Promise<void> {
		try {
			const outcome = classifyFailure(error);
			if (outcome === "unknown") await emission.settleBy(this.storedEvents);
			else emission.settleAs(outcome);
		} catch (resolutionError) {
			emission.settleAs("unknown");
			throw new AggregateError(
				[error, resolutionError],
				"publish outcome could not be resolved",
				{ cause: error },
			);
		}
	}

	/** Settles again an emit an earlier read did not find, since its write may have landed after that read. A read that fails counts against `destination`, which the event is owed to. */
	private async settleAgain(
		emission: EmissionRecord,
		destination: LedgerDestination,
	): Promise<void> {
		emission.settleAs("pending");
		try {
			await emission.settleBy(this.storedEvents);
		} catch (error) {
			this.fail(
				{ destination, key: emission.key, problem: "unsettled-outcome" },
				{ cause: error },
			);
		} finally {
			this.changed();
		}
	}

	private settleUnknownAgain(): void {
		for (const watch of this.watches.values())
			for (const emission of this.emissions.values())
				if (emission.outcome === "unknown" && watch.owed(emission))
					void this.settleAgain(emission, watch.destination);
	}

	private observeBroker(
		broker: Broker,
		instanceId: string,
		codec: Codec,
	): Broker {
		return tappedBroker(broker, {
			delivered: (sub, message) =>
				this.delivered(sub, instanceId, codec, message),
			lost: (subscription, resource) => {
				if (resource !== "messages") return;

				const id = destinationId({
					topic: subscription.topic.name,
					namespace: subscription.namespace,
					subscription: subscription.name,
					instanceId,
				});

				this.losses.set(id, (this.losses.get(id) ?? 0) + 1);
			},
		});
	}

	private delivered(
		sub: Subscription,
		instanceId: string,
		codec: Codec,
		message: DeliveredMessage,
	): DeliveredMessage {
		const destination = destinationOn(
			{
				topic: sub.topic.name,
				namespace: sub.namespace,
				subscription: sub.name,
			},
			{ delivery: sub.delivery, instanceId },
		);

		try {
			const { ledgerKey: key, ledgerTopic } = readLedgerPayload(
				message.body,
				codec,
			);
			if (ledgerTopic !== sub.topic.name || !message.topic.equals(sub.topic)) {
				this.fail({ destination, key, problem: "misrouted" });
				return message;
			}

			if (message.instanceId !== destination.instanceId) {
				this.fail({ destination, key, problem: "foreign-instance" });
				return message;
			}

			return this.counted(destination, key, message);
		} catch (error) {
			this.fail(
				{ destination, key: message.id, problem: "unreadable-delivery" },
				{ cause: error },
			);
			return message;
		} finally {
			this.changed();
		}
	}

	private counted(
		destination: LedgerDestination,
		key: string,
		message: DeliveredMessage,
	): DeliveredMessage {
		const entitled = this.entitled(destination, key);
		if (!entitled) return message;

		const { watch, emission } = entitled;
		const { deliveries } = watch.evidenceOf(key);

		if (this.fault) watch.interruptUnsettled(this.fault, key);
		if (!deliveries.mayRepeat)
			this.fail({ destination, key, problem: "repeated-delivery" });

		emission.deliver();
		if (emission.outcome === "unknown")
			void this.settleAgain(emission, destination);

		return deliveries.add(message);
	}

	/** The watch of `destination` and the emission it is owed under `key`. Evidence of anything else is a violation. */
	private entitled(
		destination: LedgerDestination,
		key: string,
	):
		| { readonly watch: LedgerWatch; readonly emission: EmissionRecord }
		| undefined {
		const watch = this.watches.get(destinationId(destination));
		const emission = this.emissions.get(
			emissionId({ topic: destination.topic, key }),
		);
		if (watch && emission && watch.owed(emission)) return { watch, emission };

		this.fail({ destination, key, problem: "no-entitlement" });

		return undefined;
	}

	private missing(): ReadonlyMap<string, readonly string[]> {
		if (this.violation) throw this.violation;

		const emissions = [...this.emissions.values()];
		const missing = new Map<string, readonly string[]>();

		for (const watch of this.watches.values()) {
			const keys = watch.missing(emissions);
			if (keys.length > 0)
				missing.set(destinationLabel(watch.destination), keys);
		}

		return missing;
	}

	private fail(failure: LedgerEvidenceFailure, options?: ErrorOptions): void {
		this.violation ??= new LedgerEvidenceError(failure, options);
	}

	private changed(): void {
		for (const verification of this.verifications) verification.check();
	}
}
