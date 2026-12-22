import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import {
	SettingDifference,
	TopicSettings,
	TopologyEntry,
} from "../domain/topology-entry";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { Bytes } from "../ports/codec";
import { Declaration } from "../ports/declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { LostResources } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import {
	BrokerResource,
	PositionResource,
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome, DeclarationTally } from "./declaration-outcome";
import { SubscriptionTerms } from "./governing-terms";
import { RetiredName, RetireRejectedError } from "./retire-rejected-error";
import { SubscriptionEnding, TopologyEndReason } from "./topology-end";
import {
	EntrySource,
	TopologyObservation,
	UnreadEntry,
} from "./topology-observation";

interface DeclaredEntry {
	readonly kind: "declared";
	readonly drift: readonly TopologyDriftObservation[];
	readonly terms?: SubscriptionTerms;
	readonly topicRetention?: TopicSettings;
}

type Declared =
	({ readonly kind: "ended" } & SubscriptionEnding) | DeclaredEntry;

const LOST: Declared = Object.freeze(lostWith(["messages"]));
const RETIRED: Declared = Object.freeze({ kind: "ended", reason: "retired" });
const NOT_DECLARED: Declared = Object.freeze({
	kind: "ended",
	reason: "not-declared",
});
const INVALID_RECORD: Declared = Object.freeze({
	kind: "ended",
	reason: "invalid-record",
});
const UNSUPPORTED_RECORD_VERSION: Declared = Object.freeze({
	kind: "ended",
	reason: "unsupported-record-version",
});

interface PositionRefused {
	readonly kind: "position-refused";
	readonly cause: TopologyWriteRefusedError;
}

type Settled = Declared | PositionRefused | { readonly kind: "waiting" };

const WAITING: Settled = Object.freeze({ kind: "waiting" });

type TopicState = "undeclared" | "active" | "retired";

/** What a reconcile does next for one entry, or how the entry settled already. */
type ReconcileStep =
	| Declared
	| { readonly kind: "create" }
	| {
			readonly kind: "replace";
			readonly current: Bytes;
			readonly next: TopologyEntry;
	  };

export interface Recreation {
	readonly topics: readonly TopicDeclaration[];
	readonly subscriptions: readonly Subscription[];
}

const NO_POSITION_READ: PositionResource = Object.freeze({
	kind: "present",
	settings: [],
});

const NO_RECREATION: Recreation = Object.freeze({
	topics: [],
	subscriptions: [],
});

interface ObservedEntry {
	readonly address: TopologyEntryAddress;
	readonly own: TopologyEntry;
	readonly inspect: () => Promise<BrokerResource | PositionResource>;
	readonly subscriptionKey?: string;
}

/** The entry the store holds beside the one this instance would write. */
interface EntryPair {
	readonly recorded: TopologyEntry;
	readonly own: TopologyEntry;
}

interface EntryReading {
	readonly drift: readonly TopologyDriftObservation[];
	readonly retired: boolean;
	readonly terms?: SubscriptionTerms;
	readonly topicRetention?: TopicSettings;
}

interface ReconcileTarget {
	readonly address: TopologyEntryAddress;
	readonly own: TopologyEntry;
	readonly inspect: () => Promise<PositionResource>;
	readonly create: () => Promise<Settled>;
	readonly changeInPlace: () => Promise<void>;
}

interface EntryPlan {
	readonly target: ReconcileTarget;
	readonly step: ReconcileStep;
}

export class Declarer {
	constructor(private readonly store: TopologyStore) {}

	/** Declares for a deploy step, which reads no subscription: writes the entries and creates the shared resources, and no broadcast position. */
	declare(
		declaration: Declaration,
		{ recreate = NO_RECREATION }: { readonly recreate?: Recreation } = {},
	): Promise<DeclarationOutcome> {
		return this.settle(declaration, {
			mode: "create",
			recreate,
			startsInstance: false,
		});
	}

	/** Declares for a start: as `declare`, and also creates this instance's broadcast positions, which it goes on to read. */
	declareToStart(declaration: Declaration): Promise<DeclarationOutcome> {
		return this.settle(declaration, {
			mode: "create",
			recreate: NO_RECREATION,
			startsInstance: true,
		});
	}

	verify(declaration: Declaration): Promise<DeclarationOutcome> {
		return this.settle(declaration, {
			mode: "verify",
			recreate: NO_RECREATION,
			startsInstance: true,
		});
	}

	private async settle(
		declaration: Declaration,
		{
			mode,
			recreate,
			startsInstance,
		}: {
			readonly mode: DeclarationMode;
			readonly recreate: Recreation;
			readonly startsInstance: boolean;
		},
	): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		for (const topic of recreate.topics)
			await this.requireRecreatable(topic, declaredAt);
		const declaredTopics = new Set(
			declaration.topics.map((topic) => topic.topic.key()),
		);
		const tally = new DeclarationTally();

		for (const topic of declaration.topics) {
			const outcome = await readable(() =>
				mode === "verify"
					? this.verifyTopic(topic, declaredAt)
					: this.declareTopic(topic, declaredAt, {
							recreating: recreate.topics.includes(topic),
						}),
			);
			tally.topic(topic.topic, outcome);
		}
		for (const subscription of declaration.subscriptions) {
			const topic = subscription.topic;
			const topicEnd = tally.topicEnd(topic);
			if (topicEnd) {
				tally.subscription(subscription, endedWith(topicEnd));
				continue;
			}

			const outcome = await readable(() =>
				this.settleSubscription(subscription, {
					mode,
					declaredAt,
					topicDeclared: declaredTopics.has(topic.key()),
					recreating: recreate.subscriptions.includes(subscription),
					startsInstance,
				}),
			);
			tally.subscription(subscription, outcome);
		}

		return tally.outcome();
	}

	private async settleSubscription(
		subscription: Subscription,
		settling: {
			readonly mode: DeclarationMode;
			readonly declaredAt: number;
			readonly topicDeclared: boolean;
			readonly recreating: boolean;
			readonly startsInstance: boolean;
		},
	): Promise<Settled> {
		const { mode, declaredAt, topicDeclared, recreating, startsInstance } =
			settling;
		let topicRetention: TopicSettings | undefined;
		if (!topicDeclared) {
			const recorded = await this.readTopic(subscription.topic);
			if (recorded?.state === "retired") return RETIRED;
			if (recorded === undefined && mode === "verify") return NOT_DECLARED;
			if (recorded === undefined) return WAITING;

			topicRetention = recorded.retention;
		}

		const settled =
			mode === "verify"
				? await this.verifySubscription(subscription, declaredAt)
				: await this.declareSubscription(subscription, declaredAt, {
						recreating,
						startsInstance,
					});
		if (settled.kind !== "declared") return settled;

		return { ...settled, topicRetention };
	}

	async reconcile(declaration: Declaration): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		const topicPlans: [TopicDeclaration, EntryPlan][] = [];
		for (const topic of declaration.topics)
			topicPlans.push([
				topic,
				await this.plan(this.topicTarget(topic, declaredAt)),
			]);
		const subscriptionPlans: [Subscription, EntryPlan][] = [];
		for (const subscription of declaration.subscriptions)
			subscriptionPlans.push([
				subscription,
				await this.plan(this.subscriptionTarget(subscription, declaredAt)),
			]);

		const tally = new DeclarationTally();
		for (const [topic, plan] of topicPlans)
			tally.topic(topic.topic, await this.reconcileEntry(plan));
		for (const [subscription, plan] of subscriptionPlans) {
			const topicEnd = tally.topicEnd(subscription.topic);
			tally.subscription(
				subscription,
				topicEnd ? endedWith(topicEnd) : await this.reconcileEntry(plan),
			);
		}

		return tally.outcome();
	}

	private topicTarget(
		topic: TopicDeclaration,
		declaredAt: number,
	): ReconcileTarget {
		return {
			address: topicAddress(topic),
			own: TopologyEntry.forTopic(topic, declaredAt),
			inspect: async () => {
				const resource = await this.store.inspectTopic(topic);
				if (resource.kind === "absent")
					return { kind: "absent", lost: ["messages"] };

				return resource;
			},
			create: () => this.declareTopic(topic, declaredAt, { recreating: false }),
			changeInPlace: () => this.store.reconcileTopic(topic),
		};
	}

	private subscriptionTarget(
		subscription: Subscription,
		declaredAt: number,
	): ReconcileTarget {
		return {
			address: { kind: "subscription", subscription },
			own: TopologyEntry.forSubscription(subscription, declaredAt),
			inspect: async () =>
				subscription.delivery === DeliveryMode.Competing
					? this.store.inspectPosition(subscription)
					: NO_POSITION_READ,
			create: () => this.createSubscription(subscription, declaredAt),
			changeInPlace: () => this.store.reconcilePosition(subscription),
		};
	}

	private async plan(target: ReconcileTarget): Promise<EntryPlan> {
		return { target, step: await readable(() => this.nextStep(target)) };
	}

	private async nextStep({
		address,
		own,
		inspect,
	}: ReconcileTarget): Promise<ReconcileStep> {
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return { kind: "create" };

		const recorded = TopologyEntry.decode(stored.bytes, address.kind);
		if (recorded.state === "retired") return RETIRED;

		const owned = recorded.owner === own.owner;
		const next = owned ? recorded.reconciledTo(own) : undefined;
		const resource = await inspect();
		if (resource.kind === "absent") return lostWith(resource.lost);
		if (!next)
			return declared(
				resource,
				recorded.differencesFrom(own),
				sourceOf(address),
			);

		return { kind: "replace", current: stored.bytes, next };
	}

	private reconcileEntry({ target, step }: EntryPlan): Promise<Settled> {
		return readable(() => this.settleFrom(step, target));
	}

	private async settleFrom(
		first: ReconcileStep,
		target: ReconcileTarget,
	): Promise<Settled> {
		let step = first;

		for (;;) {
			if (step.kind === "create") return target.create();
			if (step.kind !== "replace") return step;

			await target.changeInPlace();
			if (
				await this.store.replaceEntry(target.address, {
					current: step.current,
					next: step.next.encode(),
				})
			)
				return { kind: "declared", drift: [] };

			step = await this.nextStep(target);
		}
	}

	private async createSubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<Settled> {
		const state = await this.topicState(subscription.topic);
		if (state === "retired") return RETIRED;
		if (state === "undeclared") return WAITING;

		return this.declareSubscription(subscription, declaredAt, {
			recreating: false,
			startsInstance: false,
		});
	}

	/** Reads the entries of `declaration`, and of each topic it subscribes to or `emitted` names but does not declare for their retention and retirement alone. */
	async observe(
		declaration: Declaration,
		emitted: readonly Topic[],
	): Promise<TopologyObservation> {
		const declaredAt = await this.store.serverTime();
		const entries: ObservedEntry[] = [
			...declaration.topics.map((topic) => ({
				address: topicAddress(topic),
				own: TopologyEntry.forTopic(topic, declaredAt),
				inspect: () => this.store.inspectTopic(topic),
			})),
			...declaration.subscriptions.map((subscription) => ({
				address: { kind: "subscription", subscription } as const,
				own: TopologyEntry.forSubscription(subscription, declaredAt),
				inspect: () => this.store.inspectPosition(subscription),
				subscriptionKey: subscription.key(),
			})),
		];

		const drift: TopologyDriftObservation[] = [];
		const unread: UnreadEntry[] = [];
		const retired: TopologyEntryAddress[] = [];
		const terms = new Map<string, SubscriptionTerms>();
		const retentions = new Map<string, TopicSettings>();
		for (const entry of entries) {
			try {
				const reading = await this.observeEntry(entry);
				drift.push(...reading.drift);
				if (reading.retired) retired.push(entry.address);
				if (entry.subscriptionKey && reading.terms !== undefined)
					terms.set(entry.subscriptionKey, reading.terms);
				if (
					entry.address.kind === "topic" &&
					reading.topicRetention !== undefined
				)
					retentions.set(entry.address.topic.key(), reading.topicRetention);
			} catch (cause) {
				const { address } = entry;
				unread.push({ address, source: sourceOf(address), cause });
			}
		}

		for (const topic of undeclaredTopics(declaration, emitted)) {
			const address = { kind: "topic", topic } as const;
			try {
				const recorded = await this.readTopic(topic);
				const retention = recorded?.retention;
				if (retention !== undefined) retentions.set(topic.key(), retention);
				if (recorded?.state === "retired") retired.push(address);
			} catch (cause) {
				unread.push({ address, source: sourceOf(address), cause });
			}
		}
		return { drift, unread, retired, terms, retentions };
	}

	private async observeEntry({
		address,
		own,
		inspect,
	}: ObservedEntry): Promise<EntryReading> {
		const resource = await inspect();
		const stored = await this.store.readEntry(address);
		const recorded =
			stored.kind === "absent"
				? undefined
				: decodedOrUnreadable(stored.bytes, address.kind);
		const recordDrift = recorded?.differencesFrom(own) ?? [];

		return {
			drift: driftFrom(resource, recordDrift, sourceOf(address)),
			retired: recorded?.state === "retired",
			terms: observedTerms(resource, recorded),
			topicRetention: recorded?.retention,
		};
	}

	async retire(subscription: SubscriptionAddress): Promise<void> {
		await this.tombstone(
			{ kind: "subscription", subscription },
			{ topic: subscription.topic.name, subscription: subscription.name },
		);

		await this.store.deletePosition(subscription);
	}

	async retireTopic(topic: Topic, namespace: string): Promise<void> {
		const address = { kind: "topic", topic } as const;
		const target = { topic: topic.name };
		const stored = await this.store.readEntry(address);
		if (
			stored.kind === "present" &&
			TopologyEntry.decode(stored.bytes, "topic").owner !== namespace
		)
			throw new RetireRejectedError("not-owner", target);
		if (await this.anySubscriptionActive(topic))
			throw new RetireRejectedError("active-subscriptions", target);

		await this.tombstone(address, target);

		await this.store.deleteTopic(topic);
	}

	private async anySubscriptionActive(topic: Topic): Promise<boolean> {
		for (const subscription of await this.store.listSubscriptions(topic)) {
			const entry = await this.store.readEntry({
				kind: "subscription",
				subscription,
			});
			if (entry.kind === "present" && !isRetired(entry, "subscription"))
				return true;
		}

		return false;
	}

	private async tombstone(
		address: TopologyEntryAddress,
		target: RetiredName,
	): Promise<void> {
		let stored = await this.store.readEntry(address);

		for (;;) {
			if (stored.kind === "absent")
				throw new RetireRejectedError("not-declared", target);

			const entry = TopologyEntry.decode(stored.bytes, address.kind);
			if (entry.state === "retired") return;

			const tombstone = entry.retire().encode();
			if (
				await this.store.replaceEntry(address, {
					current: stored.bytes,
					next: tombstone,
				})
			)
				return;

			stored = await this.store.readEntry(address);
		}
	}

	async endingOf(subscription: Subscription): Promise<TopologyEndReason> {
		const ending = await readable(async () => {
			const entry = await this.store.readEntry({
				kind: "subscription",
				subscription,
			});
			if (isRetired(entry, "subscription")) return RETIRED;

			if ((await this.topicState(subscription.topic)) === "retired")
				return RETIRED;

			return LOST;
		});

		return ending.kind === "ended" ? ending.reason : "lost";
	}

	private async topicState(topic: Topic): Promise<TopicState> {
		const recorded = await this.readTopic(topic);

		return recorded?.state ?? "undeclared";
	}

	private async readTopic(topic: Topic): Promise<TopologyEntry | undefined> {
		const entry = await this.store.readEntry({ kind: "topic", topic });
		if (entry.kind === "absent") return undefined;

		return TopologyEntry.decode(entry.bytes, "topic");
	}

	private async requireRecreatable(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<void> {
		const entry = await this.store.readEntry(topicAddress(declaration));
		if (entry.kind === "absent") return;

		const recorded = decodedOrUnreadable(entry.bytes, "topic");
		if (recorded === undefined) return;

		if (recorded.owner !== declaration.owner)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `topics this namespace owns, and ${declaration.topic.name} is owned by ${recorded.owner}`,
			});
		recorded.requireSameStrategy(
			TopologyEntry.forTopic(declaration, declaredAt),
		);
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
		{ recreating }: { readonly recreating: boolean },
	): Promise<Declared> {
		const address = topicAddress(declaration);
		const source = sourceOf(address);
		const own = TopologyEntry.forTopic(declaration, declaredAt);
		const entry = await this.store.readEntry(address);
		if (entry.kind === "present" && isRetired(entry, address.kind)) {
			if (!recreating) return RETIRED;
			if (!(await this.reactivated(address, entry.bytes, own))) return RETIRED;
		}

		const inspected = await this.store.inspectTopic(declaration);
		if (!recreating && wasDeleted(entry, inspected)) return LOST;

		const resource =
			inspected.kind === "absent"
				? await this.createdTopic(declaration)
				: inspected;
		const recorded = await this.writeEntry(address, own);
		return {
			...declared(resource, recorded.differencesFrom(own), source),
			topicRetention: recorded.retention,
		};
	}

	private async verifyTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<Declared> {
		const address = topicAddress(declaration);
		const entry = await this.store.readEntry(address);
		if (entry.kind === "absent") return NOT_DECLARED;

		const recorded = TopologyEntry.decode(entry.bytes, address.kind);
		if (recorded.state === "retired") return RETIRED;

		const resource = await this.store.inspectTopic(declaration);
		const own = TopologyEntry.forTopic(declaration, declaredAt);

		return {
			...declared(resource, recorded.differencesFrom(own), sourceOf(address)),
			topicRetention: recorded.retention,
		};
	}

	private async verifySubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<Declared | PositionRefused> {
		const address = { kind: "subscription", subscription } as const;
		const entry = await this.store.readEntry(address);
		if (entry.kind === "absent") return NOT_DECLARED;

		const recorded = TopologyEntry.decode(entry.bytes, address.kind);
		if (recorded.state === "retired") return RETIRED;

		const inspected = await this.store.inspectPosition(subscription);
		if (
			inspected.kind === "absent" &&
			subscription.delivery === DeliveryMode.Competing
		)
			return lostWith(inspected.lost);
		const resource =
			inspected.kind === "absent"
				? await this.createdPosition(subscription, "new")
				: inspected;
		if (resource === undefined) return LOST;
		if (resource.kind === "position-refused") return resource;

		const own = TopologyEntry.forSubscription(subscription, declaredAt);
		return declaredSubscription(resource, { recorded, own }, sourceOf(address));
	}

	private async declareSubscription(
		subscription: Subscription,
		declaredAt: number,
		{
			recreating,
			startsInstance,
		}: { readonly recreating: boolean; readonly startsInstance: boolean },
	): Promise<Declared | PositionRefused> {
		const address = { kind: "subscription", subscription } as const;
		const source = sourceOf(address);
		const own = TopologyEntry.forSubscription(subscription, declaredAt);
		const entry = await this.store.readEntry(address);
		if (entry.kind === "present" && isRetired(entry, address.kind)) {
			if (!recreating) return RETIRED;
			if (!(await this.reactivated(address, entry.bytes, own))) return RETIRED;
		}

		const start = entry.kind === "absent" ? subscription.from : "new";
		if (start === "retained") await this.requireRetainingTopic(subscription);
		if (subscription.delivery === DeliveryMode.Broadcast && !startsInstance) {
			const recorded = await this.writeEntry(address, own);
			return declaredSubscription(NO_POSITION_READ, { recorded, own }, source);
		}

		const inspected = await this.store.inspectPosition(subscription);
		if (
			subscription.delivery === DeliveryMode.Competing &&
			!recreating &&
			entry.kind === "present" &&
			inspected.kind === "absent"
		)
			return lostWith(inspected.lost);

		const resource =
			inspected.kind === "absent"
				? await this.createdPosition(subscription, start)
				: inspected;
		if (resource === undefined) return LOST;
		if (resource.kind === "position-refused") return resource;

		const recorded = await this.writeEntry(address, own);
		return declaredSubscription(resource, { recorded, own }, source);
	}

	private async reactivated(
		address: TopologyEntryAddress,
		retired: Bytes,
		own: TopologyEntry,
	): Promise<boolean> {
		await this.store.replaceEntry(address, {
			current: retired,
			next: own.encode(),
		});

		return !isRetired(await this.store.readEntry(address), address.kind);
	}

	private async requireRetainingTopic(
		subscription: Subscription,
	): Promise<void> {
		const entry = await this.store.readEntry({
			kind: "topic",
			topic: subscription.topic,
		});
		if (
			entry.kind === "absent" ||
			!TopologyEntry.decode(entry.bytes, "topic").canStartFromRetained()
		)
			throw new InvalidDeclarationError({
				field: "from",
				requirement:
					"new, or retained on a topic whose record entry holds the window strategy",
			});
	}

	private async createdTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		await this.store.createTopic(declaration);
		return this.store.inspectTopic(declaration);
	}

	private async createdPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionResource | PositionRefused | undefined> {
		try {
			await this.store.createPosition(subscription, start);
		} catch (cause) {
			if (cause instanceof TopologyLostError) return undefined;
			if (
				cause instanceof TopologyWriteRefusedError &&
				subscription.delivery === DeliveryMode.Broadcast
			)
				return { kind: "position-refused", cause };

			throw cause;
		}
		return this.store.inspectPosition(subscription);
	}

	private async writeEntry(
		address: TopologyEntryAddress,
		own: TopologyEntry,
	): Promise<TopologyEntry> {
		await this.store.createEntry(address, own.encode());
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return own;

		return TopologyEntry.decode(stored.bytes, address.kind);
	}
}

async function readable<T>(settle: () => Promise<T>): Promise<T | Declared> {
	try {
		return await settle();
	} catch (cause) {
		if (cause instanceof InvalidRecordEntryError) return INVALID_RECORD;
		if (cause instanceof UnsupportedRecordVersionError)
			return UNSUPPORTED_RECORD_VERSION;

		throw cause;
	}
}

function decodedOrUnreadable(
	bytes: Bytes,
	kind: TopologyEntryAddress["kind"],
): TopologyEntry | undefined {
	try {
		return TopologyEntry.decode(bytes, kind);
	} catch (cause) {
		if (
			cause instanceof InvalidRecordEntryError ||
			cause instanceof UnsupportedRecordVersionError
		)
			return undefined;

		throw cause;
	}
}

function topicAddress(declaration: TopicDeclaration): TopologyEntryAddress {
	return { kind: "topic", topic: declaration.topic };
}

function sourceOf(address: TopologyEntryAddress): EntrySource {
	if (address.kind === "topic") return { topic: address.topic.name };

	const { subscription } = address;
	return {
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
	};
}

function isRetired(
	entry: StoredEntry,
	kind: TopologyEntryAddress["kind"],
): boolean {
	return (
		entry.kind === "present" &&
		TopologyEntry.decode(entry.bytes, kind).state === "retired"
	);
}

function lostWith(lost: LostResources): Declared {
	return { kind: "ended", reason: "lost", lost };
}

function endedWith(reason: TopologyEndReason): Declared {
	if (reason === "lost") return LOST;

	return { kind: "ended", reason };
}

function wasDeleted(entry: StoredEntry, resource: BrokerResource): boolean {
	return entry.kind === "present" && resource.kind === "absent";
}

function declared(
	resource: BrokerResource,
	recordDrift: readonly SettingDifference[],
	source: EntrySource,
): DeclaredEntry {
	return { kind: "declared", drift: driftFrom(resource, recordDrift, source) };
}

function declaredSubscription(
	resource: PositionResource,
	{ recorded, own }: EntryPair,
	source: EntrySource,
): Declared {
	return {
		...declared(resource, recorded.differencesFrom(own), source),
		terms: governingTerms(resource, recorded),
	};
}

function governingTerms(
	resource: PositionResource,
	recorded: TopologyEntry,
): SubscriptionTerms {
	const terms = observedTerms(resource, recorded);
	if (terms === undefined) throw new InvalidRecordEntryError("settings");

	return terms;
}

function observedTerms(
	resource: BrokerResource | PositionResource,
	recorded: TopologyEntry | undefined,
): SubscriptionTerms | undefined {
	const leaseMs = observedLeaseMs(resource, recorded);
	if (leaseMs === undefined || !recorded) return undefined;
	if (!("maxAttempts" in recorded.settings)) return undefined;

	return { leaseMs, maxAttempts: recorded.settings.maxAttempts };
}

function undeclaredTopics(
	declaration: Declaration,
	emitted: readonly Topic[],
): readonly Topic[] {
	const declared = new Set(declaration.topics.map(({ topic }) => topic.key()));
	const used = new Map(
		[...declaration.subscriptions.map(({ topic }) => topic), ...emitted].map(
			(topic) => [topic.key(), topic],
		),
	);

	return [...used.values()].filter((topic) => !declared.has(topic.key()));
}

function observedLeaseMs(
	resource: BrokerResource | PositionResource,
	recorded: TopologyEntry | undefined,
): number | undefined {
	if ("leaseMs" in resource) return resource.leaseMs;
	if (recorded && "leaseMs" in recorded.settings)
		return recorded.settings.leaseMs;

	return undefined;
}

function driftFrom(
	resource: BrokerResource,
	recordDrift: readonly SettingDifference[],
	source: EntrySource,
): readonly TopologyDriftObservation[] {
	return [...driftOf(resource, source), ...observed(recordDrift, source)];
}

function driftOf(
	resource: BrokerResource,
	source: EntrySource,
): readonly TopologyDriftObservation[] {
	if (resource.kind === "absent") return [];

	return observed(
		resource.settings.filter((setting) => setting.declared !== setting.actual),
		source,
	);
}

function observed(
	differences: readonly SettingDifference[],
	source: EntrySource,
): readonly TopologyDriftObservation[] {
	return differences.map((difference) =>
		Object.freeze({ ...source, ...difference }),
	);
}
