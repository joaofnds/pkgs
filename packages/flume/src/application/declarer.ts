import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { SettingDifference, TopologyEntry } from "../domain/topology-entry";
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
import { TopologyEnd } from "./topology-end";

type DriftSource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
}

type Declared =
	| { readonly kind: "lost" }
	| {
			readonly kind: "declared";
			readonly drift: readonly TopologyDriftObservation[];
	  };

const LOST: Declared = Object.freeze({ kind: "lost" });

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

	async declare(
		declaration: Declaration,
		recreate: readonly Subscription[] = [],
	): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		const declared = new Set(
			declaration.topics.map((topic) => topic.topic.key()),
		);
		const lostTopics = new Set<string>();
		const drift: TopologyDriftObservation[] = [];
		const waiting: Subscription[] = [];
		const ended: TopologyEnd[] = [];

		for (const topic of declaration.topics) {
			const outcome = await this.declareTopic(topic, declaredAt);
			if (outcome.kind === "lost") lostTopics.add(topic.topic.key());
			else drift.push(...outcome.drift);
		}
		for (const subscription of declaration.subscriptions) {
			const topic = subscription.topic;
			if (lostTopics.has(topic.key())) {
				ended.push({ subscription, reason: "lost" });
				continue;
			}

			if (!declared.has(topic.key()) && !(await this.topicDeclared(topic))) {
				waiting.push(subscription);
				continue;
			}

			const outcome = await this.declareSubscription(
				subscription,
				declaredAt,
				recreate.includes(subscription),
			);
			if (outcome.kind === "lost") ended.push({ subscription, reason: "lost" });
			else drift.push(...outcome.drift);
		}

		return { drift, waiting, ended };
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
		if (!(await this.topicDeclared(subscription.topic))) return [];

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
				: TopologyEntry.decode(stored.bytes, address.kind).differencesFrom(own);

		return driftFrom(resource, recordDrift, sourceOf(address));
	}

	private async topicDeclared(topic: Topic): Promise<boolean> {
		const entry = await this.store.readEntry({ kind: "topic", topic });
		return entry.kind === "present";
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<Declared> {
		const address = topicAddress(declaration);
		const source = sourceOf(address);
		const entry = await this.store.readEntry(address);
		const resource = await this.store.inspectTopic(declaration);
		if (wasDeleted(entry, resource)) return LOST;

		if (resource.kind === "absent") await this.store.createTopic(declaration);

		const recordDrift = await this.writeEntry(
			address,
			TopologyEntry.forTopic(declaration, declaredAt),
		);
		return declared(resource, recordDrift, source);
	}

	private async declareSubscription(
		subscription: Subscription,
		declaredAt: number,
		recreating: boolean,
	): Promise<Declared> {
		const address = { kind: "subscription", subscription } as const;
		const source = sourceOf(address);
		const entry = await this.store.readEntry(address);
		const resource = await this.store.inspectPosition(subscription);
		if (
			subscription.delivery === DeliveryMode.Competing &&
			!recreating &&
			wasDeleted(entry, resource)
		)
			return LOST;

		if (
			resource.kind === "absent" &&
			!(await this.positionCreated(subscription))
		)
			return LOST;

		const recordDrift = await this.writeEntry(
			address,
			TopologyEntry.forSubscription(subscription, declaredAt),
		);
		return declared(resource, recordDrift, source);
	}

	private async positionCreated(subscription: Subscription): Promise<boolean> {
		try {
			await this.store.createPosition(subscription);
			return true;
		} catch (cause) {
			if (cause instanceof TopologyLostError) return false;

			throw cause;
		}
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
