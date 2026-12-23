import {
	Broker,
	BrokerFactory,
	Clock,
	Codec,
	DeliveredMessage,
	DeliveryMode,
	EventHandler,
	Flume,
	Probe,
	PublishRefusedError,
	PublishRejectedError,
	Random,
	SubscribeOptions,
	Subscription,
} from "@joaofnds/flume";
import { assertTimerDelay, Envelope } from "@joaofnds/flume/testing";
import { LedgerDeliveries } from "./ledger-deliveries";
import {
	destinationId,
	destinationLabel,
	LedgerDestination,
} from "./ledger-destination";
import {
	LedgerEvidenceError,
	LedgerEvidenceFailure,
	LedgerEvidenceProblem,
} from "./ledger-evidence-error";
import { LedgerFault } from "./ledger-fault";
import { LedgerVerification } from "./ledger-verification";
import { LostEventsError } from "./lost-events-error";
import { ReusedKeyError } from "./reused-key-error";
import { StoredEvent, StoredEvents } from "./stored-events";
import { tappedBroker } from "./tapped-broker";
import { UnresolvedEnrollmentError } from "./unresolved-enrollment-error";
import { UnwatchedTopicError } from "./unwatched-topic-error";

export interface LedgerObservation {
	readonly destination: LedgerDestination;
	readonly key: string;
	readonly kind: "effect" | "parking";
	readonly recordId: string;
}

export interface LedgerCounts {
	readonly deliveries: number;
	readonly effects: number;
	readonly parking: number;
}

export type LedgerPublishOutcome =
	"pending" | "confirmed" | "found" | "refused" | "rejected" | "unknown";

export interface LedgerEmitOptions {
	readonly payload?: unknown;
	readonly classifyFailure?: (
		error: unknown,
	) => "refused" | "rejected" | "unknown";
}

/** One emission's identity, the topic it went to and the key that names it there. */
export interface LedgerEmission {
	readonly topic: string;
	readonly key: string;
}

export interface LedgerSubscription {
	readonly topic: string;
	readonly name: string;
}

export interface LedgerSubscribeOptions extends SubscribeOptions {
	readonly handler?: EventHandler;
}

export interface LedgerInstance {
	readonly flume: Flume;
	subscribe(
		subscription: LedgerSubscription,
		options?: LedgerSubscribeOptions,
	): LedgerDestination;
	emit(emission: LedgerEmission, options?: LedgerEmitOptions): Promise<void>;
	/** How many times this instance asked the broker to record that the destination's subscription lost messages of unknown count, as it does when it recreates a position the broker removed, and again until the broker records it. Other instances' losses are not counted, though the subscription's gaps sum them. */
	reportedLosses(destination: LedgerDestination): number;
}

interface Emission extends LedgerEmission {
	readonly eventId: string;
	readonly order: number;
	mayBeLost: boolean;
	outcome: LedgerPublishOutcome;
	deliveries: number;
}

interface Evidence {
	readonly deliveries: LedgerDeliveries;
	readonly effect: Set<string>;
	readonly parking: Set<string>;
}

interface Watch {
	readonly destination: LedgerDestination;
	readonly since: number;
	readonly evidence: Map<string, Evidence>;
}

const NOOP_PROBE: Probe = {
	published() {},
	publishFailed() {},
	handled() {},
	failed() {},
	ackFailed() {},
	parked() {},
	parkFailed() {},
};
const NOOP_HANDLER: EventHandler = { async handle() {} };

export class DeliveryLedger {
	private readonly emissions = new Map<string, Emission>();
	private readonly watches = new Map<string, Watch>();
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
			probe: NOOP_PROBE,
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

	/** The event each of `emissions` the broker confirmed stores, by the emission's key. */
	confirmedEvents(
		emissions: readonly LedgerEmission[],
	): ReadonlyMap<string, StoredEvent> {
		const events = new Map<string, StoredEvent>();
		for (const emission of emissions) {
			const recorded = this.emissions.get(emissionId(emission));
			if (recorded?.outcome !== "confirmed") continue;

			events.set(recorded.key, {
				topic: recorded.topic,
				eventId: recorded.eventId,
			});
		}
		return events;
	}

	/** Runs `run` while `fault` is under way. An event the broker holds unsettled at any moment of it may be delivered again, and once more after it. */
	async duringFault<T>(fault: LedgerFault, run: () => Promise<T>): Promise<T> {
		this.fault = fault;
		this.interruptEveryUnsettled(fault);
		if (fault.losesUnconfirmed)
			for (const emission of this.emissions.values()) emission.mayBeLost = true;

		try {
			return await run();
		} finally {
			this.interruptEveryUnsettled(fault);
			this.fault = undefined;
		}
	}

	observe({ destination, key, kind, recordId }: LedgerObservation): void {
		this.evidenceAt(destination, key)?.[kind].add(recordId);
		this.changed();
	}

	counts(destination: LedgerDestination, key: string): LedgerCounts {
		const evidence = this.watches
			.get(destinationId(destination))
			?.evidence.get(key);
		return {
			deliveries: evidence?.deliveries.count ?? 0,
			effects: evidence?.effect.size ?? 0,
			parking: evidence?.parking.size ?? 0,
		};
	}

	/** Resolves once every stored event is complete at each destination owed it, within `within` ms. It first reads the broker again about each emit still unknown, except with `within` 0, which judges the evidence as it stands. */
	async verify(options: {
		readonly within: number;
		readonly quietFor?: number;
	}): Promise<void> {
		const quietFor = options.quietFor ?? 0;

		assertTimerDelay(options.within);
		assertTimerDelay(quietFor);
		if (quietFor > 0 && quietFor >= options.within) {
			throw new RangeError(
				"a positive quiet window must fit inside the verification deadline",
			);
		}

		if (options.within === 0) {
			const missing = this.missing();
			if (missing.size > 0) throw new LostEventsError(missing);
			return;
		}

		this.settleUnknownAgain();
		const verification = new LedgerVerification(
			this.clock,
			() => this.missing(),
			{ within: options.within, quietFor },
		);
		this.verifications.add(verification);
		try {
			await verification.result;
		} finally {
			this.verifications.delete(verification);
		}
	}

	private interruptEveryUnsettled(fault: LedgerFault): void {
		for (const { destination, evidence } of this.watches.values())
			for (const [key, { deliveries }] of evidence)
				interruptUnsettled(fault, { destination, key, deliveries });
	}

	private subscribe(
		flume: Flume,
		{ topic, name }: LedgerSubscription,
		options: LedgerSubscribeOptions,
	): LedgerDestination {
		const { handler = NOOP_HANDLER, ...subscription } = options;
		const destination = destinationFor({
			topic,
			namespace: flume.namespace,
			subscription: name,
			delivery: subscription.delivery,
			instance: flume.instanceId,
		});
		const id = destinationId(destination);

		if (
			!this.watches.has(id) &&
			[...this.emissions.values()].some(
				(emission) =>
					emission.topic === topic &&
					(emission.outcome === "pending" || emission.outcome === "unknown"),
			)
		) {
			throw new UnresolvedEnrollmentError(destination);
		}

		flume.on(topic, name, handler, subscription);

		if (!this.watches.has(id)) {
			this.watches.set(id, {
				destination,
				since: this.emissions.size,
				evidence: new Map(),
			});
		}

		return Object.freeze(destination);
	}

	private async emit(
		flume: Flume,
		{ topic, key }: LedgerEmission,
		options: LedgerEmitOptions,
	): Promise<void> {
		const watched = [...this.watches.values()].some(
			(watch) => watch.destination.topic === topic,
		);
		if (!watched) throw new UnwatchedTopicError(topic);

		const id = emissionId({ topic, key });
		if (this.emissions.has(id)) throw new ReusedKeyError({ topic, key });

		const emission: Emission = {
			topic,
			key,
			eventId: this.random.id(),
			order: this.emissions.size,
			outcome: "pending",
			deliveries: 0,
			mayBeLost: this.fault?.losesUnconfirmed ?? false,
		};
		this.emissions.set(id, emission);
		this.changed();

		try {
			await flume.emit(
				topic,
				options.payload ?? { ledgerTopic: topic, ledgerKey: key },
				{ id: emission.eventId },
			);
			emission.outcome = "confirmed";
		} catch (error) {
			try {
				const outcome =
					options.classifyFailure?.(error) ?? publishOutcome(error);
				if (outcome === "unknown") await this.settleUnknown(emission);
				else emission.outcome = outcome;
			} catch (resolutionError) {
				emission.outcome = "unknown";
				throw new AggregateError(
					[error, resolutionError],
					"publish outcome could not be resolved",
					{ cause: error },
				);
			}
			throw error;
		} finally {
			this.changed();
		}
	}

	/** Settles an emit whose publish came back unknown by whether the broker stored its event. A delivery shows that it did, and settles the emit unless the broker may have lost the event since. The write may still land after a read that finds nothing, so such a read stands only when no delivery came while it ran. */
	private async settleUnknown(emission: Emission): Promise<void> {
		const { topic, eventId } = emission;
		let deliveries: number;
		do {
			deliveries = emission.deliveries;
			if (
				(deliveries > 0 && !emission.mayBeLost) ||
				(await this.storedEvents.has({ topic, eventId }))
			) {
				emission.outcome = "found";
				return;
			}
		} while (emission.deliveries > deliveries);

		emission.outcome = "unknown";
	}

	/** Settles again an emit an earlier read did not find, since its write may have landed after that read. A read that fails counts against `destination`, which the event is owed to. */
	private async settleAgain(
		emission: Emission,
		destination: LedgerDestination,
	): Promise<void> {
		emission.outcome = "pending";
		try {
			await this.settleUnknown(emission);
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
				if (emission.outcome === "unknown" && entitled(watch, emission))
					void this.settleAgain(emission, watch.destination);
	}

	private observeBroker(
		broker: Broker,
		instance: string,
		codec: Codec,
	): Broker {
		return tappedBroker(broker, {
			delivered: (sub, message) =>
				this.delivered(sub, instance, codec, message),
			lost: (subscription, resource) => {
				if (resource !== "messages") return;

				const id = destinationId({
					topic: subscription.topic.name,
					namespace: subscription.namespace,
					subscription: subscription.name,
					instanceId: instance,
				});
				this.losses.set(id, (this.losses.get(id) ?? 0) + 1);
			},
		});
	}

	private delivered(
		sub: Subscription,
		instance: string,
		codec: Codec,
		message: DeliveredMessage,
	): DeliveredMessage {
		const destination = destinationFor({
			topic: sub.topic.name,
			namespace: sub.namespace,
			subscription: sub.name,
			delivery: sub.delivery,
			instance,
		});

		try {
			const { ledgerKey, ledgerTopic } = readPayload(codec, message);
			if (
				ledgerTopic !== destination.topic ||
				!message.topic.equals(sub.topic)
			) {
				this.fail({ destination, key: ledgerKey, problem: "misrouted" });
				return message;
			}
			if (message.instanceId !== destination.instanceId) {
				this.fail({
					destination,
					key: ledgerKey,
					problem: "foreign-instance",
				});
				return message;
			}

			return this.counted(destination, ledgerKey, message);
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

	/** Counts a delivery, and returns `message` recording that the broker took its settlement. */
	private counted(
		destination: LedgerDestination,
		key: string,
		message: DeliveredMessage,
	): DeliveredMessage {
		const evidence = this.evidenceAt(destination, key);
		const emission = this.emissions.get(
			emissionId({ topic: destination.topic, key }),
		);
		if (!evidence || !emission) return message;

		if (this.fault)
			interruptUnsettled(this.fault, {
				destination,
				key,
				deliveries: evidence.deliveries,
			});
		if (!evidence.deliveries.mayRepeat)
			this.fail({ destination, key, problem: "repeated-delivery" });

		emission.deliveries += 1;
		if (emission.outcome === "unknown")
			void this.settleAgain(emission, destination);

		return evidence.deliveries.add(message);
	}

	private evidenceAt(
		destination: LedgerDestination,
		key: string,
	): Evidence | undefined {
		const watch = this.watches.get(destinationId(destination));
		const emission = this.emissions.get(
			emissionId({ topic: destination.topic, key }),
		);
		if (!watch || !emission || emission.order < watch.since) {
			this.fail({ destination, key, problem: "no-entitlement" });
			return undefined;
		}

		const existing = watch.evidence.get(key);
		if (existing) return existing;

		const created: Evidence = {
			deliveries: new LedgerDeliveries(),
			effect: new Set(),
			parking: new Set(),
		};
		watch.evidence.set(key, created);
		return created;
	}

	private missing(): Map<string, string[]> {
		if (this.violation) throw this.violation;

		const missing = new Map<string, string[]>();
		for (const watch of this.watches.values()) {
			const lost: string[] = [];
			for (const emission of this.emissions.values()) {
				if (!entitled(watch, emission)) continue;

				const evidence = watch.evidence.get(emission.key);
				if (evidence) {
					const problem = evidenceProblem(emission, evidence);
					if (problem)
						throw new LedgerEvidenceError({
							destination: watch.destination,
							key: emission.key,
							problem,
						});
				}

				const stored =
					emission.outcome === "confirmed" || emission.outcome === "found";
				if (
					emission.outcome === "pending" ||
					(stored && !completed(evidence))
				) {
					lost.push(emission.key);
				}
			}

			if (lost.length > 0)
				missing.set(destinationLabel(watch.destination), lost);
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

/** Whether `watch`'s destination is owed `emission`'s event once the broker stores it. */
function entitled(
	{ destination, since }: Watch,
	{ topic, order }: Emission,
): boolean {
	return topic === destination.topic && order >= since;
}

/** Interrupts every delivery so far of an event the broker holds unsettled while `fault` is under way. */
function interruptUnsettled(
	{ holdsSettled }: LedgerFault,
	{
		destination,
		key,
		deliveries,
	}: {
		readonly destination: LedgerDestination;
		readonly key: string;
		readonly deliveries: LedgerDeliveries;
	},
): void {
	const settled = holdsSettled?.(destination, key) ?? deliveries.settled;
	if (!settled) deliveries.interrupt();
}

function destinationFor({
	topic,
	namespace,
	subscription,
	delivery,
	instance,
}: {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
	readonly delivery: DeliveryMode | undefined;
	readonly instance: string;
}): LedgerDestination {
	if (delivery !== DeliveryMode.Broadcast)
		return { topic, namespace, subscription };

	return { topic, namespace, subscription, instanceId: instance };
}

function evidenceProblem(
	emission: Emission,
	evidence: Evidence,
): LedgerEvidenceProblem | undefined {
	if (emission.outcome === "refused" || emission.outcome === "rejected") {
		return "evidence-for-failed-publish";
	}

	if (evidence.effect.size > 1) return "multiple-effects";
	if (!evidence.deliveries.interrupted) {
		if (evidence.parking.size > 1) return "multiple-parked-records";
		if (evidence.effect.size > 0 && evidence.parking.size > 0) {
			return "effect-and-parking";
		}
	}

	return undefined;
}

function completed(evidence: Evidence | undefined): boolean {
	return (
		evidence !== undefined &&
		(evidence.effect.size > 0 || evidence.parking.size > 0)
	);
}

function emissionId({ topic, key }: LedgerEmission): string {
	return JSON.stringify([topic, key]);
}

function readPayload(codec: Codec, { body }: DeliveredMessage) {
	const payload = codec.decode(Envelope.parse(body).payload);
	if (
		typeof payload === "object" &&
		payload !== null &&
		"ledgerKey" in payload &&
		typeof payload.ledgerKey === "string" &&
		"ledgerTopic" in payload &&
		typeof payload.ledgerTopic === "string"
	) {
		return { ledgerKey: payload.ledgerKey, ledgerTopic: payload.ledgerTopic };
	}

	throw new Error("missing ledger key or topic");
}

function publishOutcome(error: unknown): "refused" | "rejected" | "unknown" {
	if (error instanceof PublishRefusedError) return "refused";
	if (error instanceof PublishRejectedError) return "rejected";

	return "unknown";
}
