import { setTimeout as sleep } from "node:timers/promises";
import {
	activateConsumer,
	Broker,
	Clock,
	Codec,
	DeliveredMessage,
	DeliveryMode,
	Envelope,
	EventHandler,
	Flume,
	JsonRecord,
	Probe,
	PublishOutcomeError,
	SubscribeOptions,
	Subscription,
} from "@joaofnds/flume";
import {
	destinationId,
	destinationLabel,
	LedgerDestination,
} from "./ledger-destination";
import { LedgerEvidenceError } from "./ledger-evidence-error";
import { LostEventsError } from "./lost-events-error";
import { ReusedKeyError } from "./reused-key-error";
import { UnwatchedTopicError } from "./unwatched-topic-error";

export interface LedgerObservation {
	readonly destination: LedgerDestination;
	readonly key: string;
	readonly kind: "effect" | "parking";
	readonly recordId: string;
}

export type LedgerPublishOutcome =
	"pending" | "confirmed" | "refused" | "rejected" | "unknown";

export interface LedgerEmitOptions {
	readonly allowRedelivery?: boolean;
	readonly payload?: unknown;
	readonly classifyFailure?: (
		error: unknown,
	) => "refused" | "rejected" | "unknown";
}

export interface LedgerSubscribeOptions extends SubscribeOptions {
	readonly handler?: EventHandler;
}

export interface LedgerInstance {
	readonly flume: Flume;
	subscribe(
		topic: string,
		name: string,
		options?: LedgerSubscribeOptions,
	): LedgerDestination;
	emit(topic: string, key: string, options?: LedgerEmitOptions): Promise<void>;
}

interface Emission {
	readonly topic: string;
	readonly key: string;
	readonly order: number;
	readonly allowRedelivery: boolean;
	outcome: LedgerPublishOutcome;
}

interface Evidence {
	deliveries: number;
	readonly effect: Set<string>;
	readonly parking: Set<string>;
}

interface Watch {
	readonly destination: LedgerDestination;
	readonly since: number;
	readonly evidence: Map<string, Evidence>;
}

const NOOP_PROBE: Probe = {
	dispatched() {},
	dispatchFailed() {},
	processed() {},
	failed() {},
	ackFailed() {},
	deadLettered() {},
};
const NOOP_HANDLER: EventHandler = { async handle() {} };
const MAX_TIMER_MS = 2 ** 31 - 1;

export class DeliveryLedger {
	private readonly emissions = new Map<string, Emission>();
	private readonly watches = new Map<string, Watch>();
	private violation?: LedgerEvidenceError;

	instance(props: {
		namespace: string;
		broker: Broker;
		codec: Codec;
		clock: Clock;
		instanceId?: string;
	}): LedgerInstance {
		const instanceId = props.instanceId;
		const flume = new Flume({
			namespace: props.namespace,
			broker: this.observeBroker(props.broker, props.codec, instanceId),
			codec: props.codec,
			clock: props.clock,
			probe: NOOP_PROBE,
		});

		return {
			flume,
			subscribe: (topic, name, options = {}) =>
				this.subscribe(flume, instanceId, topic, name, options),
			emit: (topic, key, options = {}) => this.emit(flume, topic, key, options),
		};
	}

	outcome(topic: string, key: string): LedgerPublishOutcome | undefined {
		return this.emissions.get(emissionId(topic, key))?.outcome;
	}

	observe({ destination, key, kind, recordId }: LedgerObservation): void {
		this.evidenceAt(destination, key)?.[kind].add(recordId);
	}

	counts(destination: LedgerDestination, key: string) {
		const evidence = this.watches
			.get(destinationId(destination))
			?.evidence.get(key);
		return {
			deliveries: evidence?.deliveries ?? 0,
			effects: evidence?.effect.size ?? 0,
			parking: evidence?.parking.size ?? 0,
		};
	}

	async verify(options: {
		readonly within: number;
		readonly quietFor?: number;
	}): Promise<void> {
		const quietFor = options.quietFor ?? 0;

		if (
			!validDuration(options.within) ||
			!validDuration(quietFor) ||
			(quietFor > 0 && quietFor >= options.within)
		) {
			throw new RangeError(
				"a positive quiet window must fit inside the verification deadline",
			);
		}

		const deadline = performance.now() + options.within;
		let missing = this.missing();
		if (options.within === 0) {
			if (missing.size > 0) throw new LostEventsError(missing);
			return;
		}

		let quietSince: number | undefined;
		let reserved = this.emissions.size;
		while (performance.now() <= deadline) {
			const now = performance.now();
			if (reserved !== this.emissions.size) {
				quietSince = undefined;
				reserved = this.emissions.size;
			}
			missing = this.missing();
			quietSince = missing.size === 0 ? (quietSince ?? now) : undefined;
			if (quietSince !== undefined && now - quietSince >= quietFor) return;

			await sleep(Math.min(10, Math.max(0, deadline - now)));
		}

		if (missing.size > 0) throw new LostEventsError(missing);
		throw new Error(
			"delivery ledger did not complete verification within its deadline",
		);
	}

	private subscribe(
		flume: Flume,
		instance: string | undefined,
		topic: string,
		name: string,
		options: LedgerSubscribeOptions,
	): LedgerDestination {
		const { handler = NOOP_HANDLER, ...subscription } = options;
		const destination = destinationFor({
			topic,
			namespace: flume.namespace,
			subscription: name,
			delivery: subscription.delivery,
			instance,
		});
		const id = destinationId(destination);

		if (
			!this.watches.has(id) &&
			subscription.startFrom !== "beginning" &&
			[...this.emissions.values()].some(
				(emission) =>
					emission.topic === topic &&
					(emission.outcome === "pending" || emission.outcome === "unknown"),
			)
		) {
			throw new LedgerEvidenceError(
				destination,
				"<enrollment>",
				"publish outcome is unresolved at enrollment",
			);
		}

		flume.on(topic, name, handler, subscription);

		if (!this.watches.has(id)) {
			this.watches.set(id, {
				destination,
				since: subscription.startFrom === "beginning" ? 0 : this.emissions.size,
				evidence: new Map(),
			});
		}

		return Object.freeze(destination);
	}

	private async emit(
		flume: Flume,
		topic: string,
		key: string,
		options: LedgerEmitOptions,
	): Promise<void> {
		const watched = [...this.watches.values()].some(
			(watch) => watch.destination.topic === topic,
		);
		if (!watched) throw new UnwatchedTopicError(topic);

		const id = emissionId(topic, key);
		if (this.emissions.has(id)) throw new ReusedKeyError(topic, key);

		const emission: Emission = {
			topic,
			key,
			order: this.emissions.size,
			outcome: "pending",
			allowRedelivery: options.allowRedelivery ?? false,
		};
		this.emissions.set(id, emission);

		try {
			await flume.emit(
				topic,
				options.payload ??
					new JsonRecord([
						["ledgerTopic", topic],
						["ledgerKey", key],
					]),
			);
			emission.outcome = "confirmed";
		} catch (error) {
			emission.outcome = "unknown";
			try {
				emission.outcome =
					options.classifyFailure?.(error) ??
					(error instanceof PublishOutcomeError ? error.outcome : "unknown");
			} catch (classificationError) {
				throw new AggregateError(
					[error, classificationError],
					"publish failure could not be classified",
					{ cause: error },
				);
			}
			throw error;
		}
	}

	private observeBroker(
		broker: Broker,
		codec: Codec,
		instance: string | undefined,
	): Broker {
		const prepare: Broker["prepare"] = (sub, deliver, signal) =>
			broker.prepare(
				sub,
				(message) => {
					this.delivered(sub, instance, codec, message);
					return deliver(message);
				},
				signal,
			);
		return {
			get lifetime() {
				return broker.lifetime;
			},
			publishWindow: broker.publishWindow,
			publish: (topic, body, staged) => broker.publish(topic, body, staged),
			prepare,
			consume: async (sub, deliver) =>
				activateConsumer(await prepare(sub, deliver)),
		};
	}

	private delivered(
		sub: Subscription,
		instance: string | undefined,
		codec: Codec,
		message: DeliveredMessage,
	): void {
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
				this.fail(
					destination,
					ledgerKey,
					`misrouted from ${ledgerTopic} via ${message.topic.name}`,
				);
				return;
			}
			if (message.instanceId !== destination.instanceId) {
				this.fail(
					destination,
					ledgerKey,
					"delivery instance does not match its destination",
				);
				return;
			}

			const evidence = this.evidenceAt(destination, ledgerKey);
			if (evidence) evidence.deliveries += 1;
		} catch (error) {
			this.fail(
				destination,
				message.id,
				`invalid delivery evidence: ${String(error)}`,
			);
		}
	}

	private evidenceAt(
		destination: LedgerDestination,
		key: string,
	): Evidence | undefined {
		const watch = this.watches.get(destinationId(destination));
		const emission = this.emissions.get(emissionId(destination.topic, key));
		if (!watch || !emission || emission.order < watch.since) {
			this.fail(destination, key, "no matching entitlement");
			return undefined;
		}

		const existing = watch.evidence.get(key);
		if (existing) return existing;

		const created: Evidence = {
			deliveries: 0,
			effect: new Set(),
			parking: new Set(),
		};
		watch.evidence.set(key, created);
		return created;
	}

	private missing(): Map<string, string[]> {
		if (this.violation) throw this.violation;

		const observed = new Set<string>();
		for (const watch of this.watches.values()) {
			for (const key of watch.evidence.keys()) {
				observed.add(emissionId(watch.destination.topic, key));
			}
		}

		const missing = new Map<string, string[]>();
		for (const watch of this.watches.values()) {
			const lost: string[] = [];
			for (const emission of this.emissions.values()) {
				if (
					emission.topic !== watch.destination.topic ||
					emission.order < watch.since
				) {
					continue;
				}

				const evidence = watch.evidence.get(emission.key);
				if (evidence) {
					const problem = evidenceProblem(emission, evidence);
					if (problem)
						throw new LedgerEvidenceError(
							watch.destination,
							emission.key,
							problem,
						);
				}

				const admitted =
					emission.outcome === "confirmed" ||
					(emission.outcome === "unknown" &&
						observed.has(emissionId(emission.topic, emission.key)));
				if (
					emission.outcome === "pending" ||
					(admitted && !completed(evidence))
				) {
					lost.push(emission.key);
				}
			}

			if (lost.length > 0)
				missing.set(destinationLabel(watch.destination), lost);
		}

		return missing;
	}

	private fail(
		destination: LedgerDestination,
		key: string,
		reason: string,
	): void {
		this.violation ??= new LedgerEvidenceError(destination, key, reason);
	}
}

function destinationFor({
	topic,
	namespace,
	subscription,
	delivery,
	instance,
}: {
	readonly topic: string;
	readonly namespace?: string;
	readonly subscription: string;
	readonly delivery: DeliveryMode | undefined;
	readonly instance: string | undefined;
}): LedgerDestination {
	if (delivery !== DeliveryMode.Broadcast)
		return { topic, namespace, subscription };
	if (!instance)
		throw new Error("broadcast evidence requires an explicit instanceId");

	return { topic, namespace, subscription, instanceId: instance };
}

function evidenceProblem(
	emission: Emission,
	evidence: Evidence,
): string | undefined {
	if (emission.outcome === "refused" || emission.outcome === "rejected") {
		return `unexpected evidence for ${emission.outcome} publication`;
	}

	if (evidence.effect.size > 1) return "multiple committed effects";
	if (!emission.allowRedelivery) {
		if (evidence.deliveries > 1)
			return "repeated delivery outside a declared fault";
		if (evidence.parking.size > 1)
			return "multiple parked records outside a declared fault";
		if (evidence.effect.size > 0 && evidence.parking.size > 0) {
			return "effect and parking both recorded outside a declared fault";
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

function validDuration(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMER_MS;
}

function emissionId(topic: string, key: string): string {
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
