import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { SettingDifference, TopologyEntry } from "../domain/topology-entry";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { Bytes } from "../ports/codec";
import { Declaration } from "../ports/declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyLostError } from "../ports/topology-lost-error";
import {
	BrokerResource,
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { DeclarationMode } from "./declaration-mode";
import { RetiredName, RetireRejectedError } from "./retire-rejected-error";
import { TopologyEnd, TopologyEndReason } from "./topology-end";

type DriftSource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
	readonly endedTopics: readonly Topic[];
}

type Declared =
	| { readonly kind: "ended"; readonly reason: TopologyEndReason }
	| {
			readonly kind: "declared";
			readonly drift: readonly TopologyDriftObservation[];
	  };

const LOST: Declared = Object.freeze({ kind: "ended", reason: "lost" });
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

type Settled = Declared | { readonly kind: "waiting" };

const WAITING: Settled = Object.freeze({ kind: "waiting" });

type TopicState = "undeclared" | "active" | "retired";

type Reconciliation =
	| { readonly kind: "create" }
	| { readonly kind: "foreign"; readonly drift: readonly SettingDifference[] }
	| {
			readonly kind: "replace";
			readonly current: Bytes;
			readonly next: TopologyEntry;
	  };

interface EntryPlan {
	readonly address: TopologyEntryAddress;
	readonly own: TopologyEntry;
	readonly source: DriftSource;
	readonly step: Reconciliation;
	readonly create: () => Promise<readonly TopologyDriftObservation[]>;
}

export class Declarer {
	constructor(private readonly store: TopologyStore) {}

	declare(
		declaration: Declaration,
		recreate: readonly Subscription[] = [],
	): Promise<DeclarationOutcome> {
		return this.settle(declaration, "create", recreate);
	}

	verify(declaration: Declaration): Promise<DeclarationOutcome> {
		return this.settle(declaration, "verify", []);
	}

	private async settle(
		declaration: Declaration,
		mode: DeclarationMode,
		recreate: readonly Subscription[],
	): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		const declaredTopics = new Set(
			declaration.topics.map((topic) => topic.topic.key()),
		);
		const topicEnds = new Map<string, TopologyEndReason>();
		const drift: TopologyDriftObservation[] = [];
		const waiting: Subscription[] = [];
		const ended: TopologyEnd[] = [];
		const endedTopics: Topic[] = [];

		for (const topic of declaration.topics) {
			const outcome = await readable(() =>
				mode === "verify"
					? this.verifyTopic(topic, declaredAt)
					: this.declareTopic(topic, declaredAt),
			);
			if (outcome.kind === "declared") {
				drift.push(...outcome.drift);
				continue;
			}

			topicEnds.set(topic.topic.key(), outcome.reason);
			endedTopics.push(topic.topic);
		}
		for (const subscription of declaration.subscriptions) {
			const topic = subscription.topic;
			const topicEnd = topicEnds.get(topic.key());
			if (topicEnd) {
				ended.push({ subscription, reason: topicEnd });
				continue;
			}

			const outcome = await readable(() =>
				this.settleSubscription(subscription, {
					mode,
					declaredAt,
					topicDeclared: declaredTopics.has(topic.key()),
					recreating: recreate.includes(subscription),
				}),
			);
			if (outcome.kind === "waiting") waiting.push(subscription);
			else if (outcome.kind === "ended")
				ended.push({ subscription, reason: outcome.reason });
			else drift.push(...outcome.drift);
		}

		return { drift, waiting, ended, endedTopics };
	}

	private async settleSubscription(
		subscription: Subscription,
		settling: {
			readonly mode: DeclarationMode;
			readonly declaredAt: number;
			readonly topicDeclared: boolean;
			readonly recreating: boolean;
		},
	): Promise<Settled> {
		const { mode, declaredAt, topicDeclared, recreating } = settling;
		if (!topicDeclared) {
			const state = await this.topicState(subscription.topic);
			if (state === "retired") return RETIRED;
			if (state === "undeclared" && mode === "verify") return NOT_DECLARED;
			if (state === "undeclared") return WAITING;
		}

		if (mode === "verify")
			return this.verifySubscription(subscription, declaredAt);

		return this.declareSubscription(subscription, declaredAt, recreating);
	}

	async reconcile(
		declaration: Declaration,
	): Promise<readonly TopologyDriftObservation[]> {
		const declaredAt = await this.store.serverTime();
		const plans: EntryPlan[] = [];
		for (const topic of declaration.topics) {
			const own = TopologyEntry.forTopic(topic, declaredAt);
			plans.push(
				await this.plan(topicAddress(topic), own, async () => {
					const outcome = await this.declareTopic(topic, declaredAt);
					return outcome.kind === "declared" ? outcome.drift : [];
				}),
			);
		}
		for (const subscription of declaration.subscriptions) {
			const own = TopologyEntry.forSubscription(subscription, declaredAt);
			plans.push(
				await this.plan({ kind: "subscription", subscription }, own, () =>
					this.createSubscription(subscription, declaredAt),
				),
			);
		}

		const drift: TopologyDriftObservation[] = [];
		for (const plan of plans) drift.push(...(await this.reconcileEntry(plan)));
		return drift;
	}

	private async plan(
		address: TopologyEntryAddress,
		own: TopologyEntry,
		create: EntryPlan["create"],
	): Promise<EntryPlan> {
		const stored = await this.store.readEntry(address);

		return {
			address,
			own,
			source: sourceOf(address),
			step: reconciliation(stored, own, address.kind),
			create,
		};
	}

	private async reconcileEntry({
		address,
		own,
		source,
		step: first,
		create,
	}: EntryPlan): Promise<readonly TopologyDriftObservation[]> {
		let step = first;

		for (;;) {
			if (step.kind === "create") return create();
			if (step.kind === "foreign") return observed(step.drift, source);

			const next = step.next.encode();
			if (await this.store.replaceEntry(address, step.current, next)) return [];

			const stored = await this.store.readEntry(address);
			step = reconciliation(stored, own, address.kind);
		}
	}

	private async createSubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<readonly TopologyDriftObservation[]> {
		if ((await this.topicState(subscription.topic)) !== "active") return [];

		const outcome = await this.declareSubscription(
			subscription,
			declaredAt,
			false,
		);
		return outcome.kind === "declared" ? outcome.drift : [];
	}

	async observe(
		declaration: Declaration,
	): Promise<readonly TopologyDriftObservation[]> {
		const declaredAt = await this.store.serverTime();
		const drift: TopologyDriftObservation[] = [];
		for (const topic of declaration.topics) {
			const own = TopologyEntry.forTopic(topic, declaredAt);
			const resource = await this.store.inspectTopic(topic);
			drift.push(
				...(await this.observeEntry(topicAddress(topic), own, resource)),
			);
		}
		for (const subscription of declaration.subscriptions) {
			const own = TopologyEntry.forSubscription(subscription, declaredAt);
			const resource = await this.store.inspectPosition(subscription);
			const address = { kind: "subscription", subscription } as const;
			drift.push(...(await this.observeEntry(address, own, resource)));
		}
		return drift;
	}

	private async observeEntry(
		address: TopologyEntryAddress,
		own: TopologyEntry,
		resource: BrokerResource,
	): Promise<readonly TopologyDriftObservation[]> {
		const stored = await this.store.readEntry(address);
		const recordDrift =
			stored.kind === "absent"
				? []
				: recordedDifferences(stored.bytes, address.kind, own);

		return driftFrom(resource, recordDrift, sourceOf(address));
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
			if (await this.store.replaceEntry(address, stored.bytes, tombstone))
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
		const entry = await this.store.readEntry({ kind: "topic", topic });
		if (entry.kind === "absent") return "undeclared";

		return TopologyEntry.decode(entry.bytes, "topic").state;
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<Declared> {
		const address = topicAddress(declaration);
		const source = sourceOf(address);
		const entry = await this.store.readEntry(address);
		if (isRetired(entry, address.kind)) return RETIRED;

		const inspected = await this.store.inspectTopic(declaration);
		if (wasDeleted(entry, inspected)) return LOST;

		const resource =
			inspected.kind === "absent"
				? await this.createdTopic(declaration)
				: inspected;
		const recordDrift = await this.writeEntry(
			address,
			TopologyEntry.forTopic(declaration, declaredAt),
		);
		return declared(resource, recordDrift, source);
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

		return declared(resource, recorded.differencesFrom(own), sourceOf(address));
	}

	private async verifySubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<Declared> {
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
			return LOST;
		const resource =
			inspected.kind === "absent"
				? await this.createdPosition(subscription, "new")
				: inspected;
		if (resource === undefined) return LOST;

		const own = TopologyEntry.forSubscription(subscription, declaredAt);
		return declared(resource, recorded.differencesFrom(own), sourceOf(address));
	}

	private async declareSubscription(
		subscription: Subscription,
		declaredAt: number,
		recreating: boolean,
	): Promise<Declared> {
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

		const inspected = await this.store.inspectPosition(subscription);
		if (
			subscription.delivery === DeliveryMode.Competing &&
			!recreating &&
			wasDeleted(entry, inspected)
		)
			return LOST;

		const resource =
			inspected.kind === "absent"
				? await this.createdPosition(subscription, start)
				: inspected;
		if (resource === undefined) return LOST;

		const recordDrift = await this.writeEntry(address, own);
		return declared(resource, recordDrift, source);
	}

	private async reactivated(
		address: TopologyEntryAddress,
		retired: Bytes,
		own: TopologyEntry,
	): Promise<boolean> {
		await this.store.replaceEntry(address, retired, own.encode());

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
	): Promise<BrokerResource | undefined> {
		try {
			await this.store.createPosition(subscription, start);
		} catch (cause) {
			if (cause instanceof TopologyLostError) return undefined;

			throw cause;
		}
		return this.store.inspectPosition(subscription);
	}

	private async writeEntry(
		address: TopologyEntryAddress,
		own: TopologyEntry,
	): Promise<readonly SettingDifference[]> {
		await this.store.createEntry(address, own.encode());
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return [];

		return TopologyEntry.decode(stored.bytes, address.kind).differencesFrom(
			own,
		);
	}
}

async function readable<T extends Settled>(
	settle: () => Promise<T>,
): Promise<T | Declared> {
	try {
		return await settle();
	} catch (cause) {
		if (cause instanceof InvalidRecordEntryError) return INVALID_RECORD;
		if (cause instanceof UnsupportedRecordVersionError)
			return UNSUPPORTED_RECORD_VERSION;

		throw cause;
	}
}

function recordedDifferences(
	bytes: Bytes,
	kind: TopologyEntryAddress["kind"],
	own: TopologyEntry,
): readonly SettingDifference[] {
	try {
		return TopologyEntry.decode(bytes, kind).differencesFrom(own);
	} catch (cause) {
		if (
			cause instanceof InvalidRecordEntryError ||
			cause instanceof UnsupportedRecordVersionError
		)
			return [];

		throw cause;
	}
}

function topicAddress(declaration: TopicDeclaration): TopologyEntryAddress {
	return { kind: "topic", topic: declaration.topic };
}

function sourceOf(address: TopologyEntryAddress): DriftSource {
	if (address.kind === "topic") return { topic: address.topic.name };

	const { subscription } = address;
	return {
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
	};
}

function reconciliation(
	stored: StoredEntry,
	own: TopologyEntry,
	kind: TopologyEntryAddress["kind"],
): Reconciliation {
	if (stored.kind === "absent") return { kind: "create" };

	const recorded = TopologyEntry.decode(stored.bytes, kind);
	if (recorded.owner !== own.owner)
		return { kind: "foreign", drift: recorded.differencesFrom(own) };

	return {
		kind: "replace",
		current: stored.bytes,
		next: recorded.reconciledTo(own),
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

function wasDeleted(entry: StoredEntry, resource: BrokerResource): boolean {
	return entry.kind === "present" && resource.kind === "absent";
}

function declared(
	resource: BrokerResource,
	recordDrift: readonly SettingDifference[],
	source: DriftSource,
): Declared {
	return { kind: "declared", drift: driftFrom(resource, recordDrift, source) };
}

function driftFrom(
	resource: BrokerResource,
	recordDrift: readonly SettingDifference[],
	source: DriftSource,
): readonly TopologyDriftObservation[] {
	return [...driftOf(resource, source), ...observed(recordDrift, source)];
}

function driftOf(
	resource: BrokerResource,
	source: DriftSource,
): readonly TopologyDriftObservation[] {
	if (resource.kind === "absent") return [];

	return observed(
		resource.settings.filter((setting) => setting.declared !== setting.actual),
		source,
	);
}

function observed(
	differences: readonly SettingDifference[],
	source: DriftSource,
): readonly TopologyDriftObservation[] {
	return differences.map((difference) =>
		Object.freeze({ ...source, ...difference }),
	);
}
