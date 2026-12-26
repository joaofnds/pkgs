import { BrokerFactory, Clock, Codec, Flume, Random } from "@joaofnds/flume";
import {
	Broker,
	DeliveredMessage,
	Subscription,
} from "@joaofnds/flume/adapter";
import { wholeTimerDelay } from "@joaofnds/flume/adapter/testing";

import { IdleHandler } from "./idle-handler";
import {
	destinationId,
	destinationLabel,
	destinationOn,
	LedgerDestination,
} from "./ledger-destination";
import {
	EmissionRecord,
	LedgerEmission,
	LedgerPublishOutcome,
} from "./ledger-emission";
import { LedgerEmissions } from "./ledger-emissions";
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
import { SilentProbe } from "./silent-probe";
import { StoredEvent, StoredEvents } from "./stored-events";
import { TappedBroker } from "./tapped-broker";
import { UnresolvedEnrollmentError } from "./unresolved-enrollment-error";
import { UnwatchedTopicError } from "./unwatched-topic-error";

export class DeliveryLedger {
	private readonly emissions: LedgerEmissions;
	private readonly watches = new Map<string, LedgerWatch>();
	private readonly verifications = new Set<LedgerVerification>();
	private readonly losses = new Map<string, number>();
	private readonly clock: Clock;
	private readonly random: Random;
	private readonly storedEvents: StoredEvents;
	private fault?: LedgerFault;
	private violation?: LedgerEvidenceError;

	constructor(props: {
		readonly clock: Clock;
		readonly random: Random;
		readonly storedEvents: StoredEvents;
	}) {
		this.clock = props.clock;
		this.random = props.random;
		this.emissions = new LedgerEmissions(props.random);
		this.storedEvents = props.storedEvents;
	}

	instance(props: {
		readonly namespace: string;
		readonly broker: BrokerFactory;
		readonly codec: Codec;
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
			lossesReportedHere: (destination) =>
				this.lossesOf(
					destinationId({ ...destination, instanceId: flume.instanceId }),
				),
		};
	}

	maybeOutcome(emission: LedgerEmission): LedgerPublishOutcome | undefined {
		return this.emissions.maybeEmission(emission)?.outcome;
	}

	confirmedEvents(
		emissions: readonly LedgerEmission[],
	): ReadonlyMap<string, StoredEvent> {
		return this.emissions.confirmed(emissions);
	}

	async duringFault<T>(fault: LedgerFault, run: () => Promise<T>): Promise<T> {
		this.fault = fault;
		this.interruptEveryUnsettled(fault);
		if (fault.losesUnconfirmed) this.emissions.exposeToLoss();

		try {
			return await run();
		} finally {
			this.interruptEveryUnsettled(fault);
			this.fault = undefined;
		}
	}

	observe({ destination, key, kind, recordId }: LedgerObservation): void {
		const entitled = this.maybeEntitled(destination, key);

		if (entitled) {
			entitled.watch.evidenceOf(key).record({ kind, recordId });
		} else {
			this.fail({ destination, key, problem: "no-entitlement" });
		}

		this.changed();
	}

	counts(destination: LedgerDestination, key: string): LedgerCounts {
		const watch = this.watches.get(destinationId(destination));
		if (watch === undefined) return NO_EVIDENCE;

		return watch.counts(key);
	}

	async verifyNow(): Promise<void> {
		const missing = this.missing();
		if (missing.size > 0) throw new LostEventsError(missing);
	}

	async verify(options: {
		readonly within: number;
		readonly quietFor?: number;
	}): Promise<void> {
		const within = wholeTimerDelay(options.within);
		const quietFor = wholeTimerDelay(options.quietFor ?? 0);

		if (quietFor > 0 && quietFor >= within) {
			throw new RangeError(
				"a positive quiet window must fit inside the verification deadline",
			);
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
		for (const watch of this.watches.values()) {
			watch.interruptEveryUnsettled(fault);
		}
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

		if (!watched && this.emissions.hasPendingOutcomeOn(topic)) {
			throw new UnresolvedEnrollmentError(destination);
		}

		flume.on({ topic, subscription: name }, handler, options);
		if (!watched) {
			this.watches.set(id, new LedgerWatch(destination, this.emissions.size));
		}

		return Object.freeze(destination);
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
		const watched = Array.from(this.watches.values()).some(
			({ destination }) => destination.topic === topic,
		);
		if (!watched) throw new UnwatchedTopicError(topic);

		const emission = this.emissions.record({ topic, key });

		if (this.fault?.losesUnconfirmed) emission.exposeToLoss();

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
			if (outcome === "unknown") {
				await emission.settleBy(this.storedEvents);
			} else {
				emission.settleAs(outcome);
			}
		} catch (resolutionError) {
			emission.settleAs("unknown");
			throw new AggregateError(
				[error, resolutionError],
				"publish outcome could not be resolved",
				{ cause: resolutionError },
			);
		}
	}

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
		for (const watch of this.watches.values()) {
			for (const emission of this.emissions.all) {
				if (emission.outcome === "unknown" && watch.owed(emission)) {
					void this.settleAgain(emission, watch.destination);
				}
			}
		}
	}

	private observeBroker(
		broker: Broker,
		instanceId: string,
		codec: Codec,
	): Broker {
		return new TappedBroker(broker, {
			delivered: (sub, message) =>
				this.delivered(sub, instanceId, codec, message),
			recordLoss: (subscription, resource) => {
				if (resource !== "messages") return;

				const id = destinationId({
					topic: subscription.topic.name,
					namespace: subscription.namespace,
					subscription: subscription.name,
					instanceId,
				});

				this.losses.set(id, this.lossesOf(id) + 1);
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
		const entitled = this.maybeEntitled(destination, key);
		if (!entitled) {
			this.fail({ destination, key, problem: "no-entitlement" });
			return message;
		}

		const { watch, emission } = entitled;
		const evidence = watch.evidenceOf(key);

		if (this.fault) watch.interruptUnsettled(this.fault, key);
		if (!evidence.deliveries.mayRepeat) {
			this.fail({ destination, key, problem: "repeated-delivery" });
		}

		emission.deliver();
		if (emission.outcome === "unknown") {
			void this.settleAgain(emission, destination);
		}

		return evidence.deliveries.add(message);
	}

	private maybeEntitled(
		destination: LedgerDestination,
		key: string,
	):
		| { readonly watch: LedgerWatch; readonly emission: EmissionRecord }
		| undefined {
		const watch = this.watches.get(destinationId(destination));
		const emission = this.emissions.maybeEmission({
			topic: destination.topic,
			key,
		});

		return watch && emission && watch.owed(emission)
			? { watch, emission }
			: undefined;
	}

	private lossesOf(destination: string): number {
		const losses = this.losses.get(destination);
		if (losses === undefined) return 0;

		return losses;
	}

	private missing(): ReadonlyMap<string, readonly string[]> {
		if (this.violation) throw this.violation;

		const missing = new Map<string, readonly string[]>();

		for (const watch of this.watches.values()) {
			const keys = watch.missing(this.emissions.all);
			if (keys.length > 0) {
				missing.set(destinationLabel(watch.destination), keys);
			}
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
