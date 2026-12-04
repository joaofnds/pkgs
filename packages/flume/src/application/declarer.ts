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

type DriftSource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly lost: readonly Subscription[];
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

interface TopicPlan {
	readonly topic: TopicDeclaration;
	readonly own: TopologyEntry;
	readonly step: Reconciliation;
}

export class Declarer {
	constructor(private readonly store: TopologyStore) {}

	async declare(declaration: Declaration): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		const declared = new Set(
			declaration.topics.map((topic) => topic.topic.key()),
		);
		const lostTopics = new Set<string>();
		const drift: TopologyDriftObservation[] = [];
		const waiting: Subscription[] = [];
		const lost: Subscription[] = [];

		for (const topic of declaration.topics) {
			const outcome = await this.declareTopic(topic, declaredAt);
			if (outcome.kind === "lost") lostTopics.add(topic.topic.key());
			else drift.push(...outcome.drift);
		}
		for (const subscription of declaration.subscriptions) {
			const topic = subscription.topic;
			if (lostTopics.has(topic.key())) {
				lost.push(subscription);
				continue;
			}

			if (!declared.has(topic.key()) && !(await this.topicDeclared(topic))) {
				waiting.push(subscription);
				continue;
			}

			const outcome = await this.declareSubscription(subscription, declaredAt);
			if (outcome.kind === "lost") lost.push(subscription);
			else drift.push(...outcome.drift);
		}

		return { drift, waiting, lost };
	}

	async reconcile(
		declaration: Declaration,
	): Promise<readonly TopologyDriftObservation[]> {
		const declaredAt = await this.store.serverTime();
		const plans: TopicPlan[] = [];
		for (const topic of declaration.topics) {
			const own = TopologyEntry.forTopic(topic, declaredAt);
			const stored = await this.store.readEntry(topicAddress(topic));
			plans.push({ topic, own, step: reconciliation(stored, own) });
		}

		const drift: TopologyDriftObservation[] = [];
		for (const plan of plans) drift.push(...(await this.reconcileTopic(plan)));
		return drift;
	}

	private async reconcileTopic({
		topic,
		own,
		step: first,
	}: TopicPlan): Promise<readonly TopologyDriftObservation[]> {
		const address = topicAddress(topic);
		let step = first;

		for (;;) {
			if (step.kind === "create") {
				const outcome = await this.declareTopic(topic, own.declaredAt);
				return outcome.kind === "declared" ? outcome.drift : [];
			}
			if (step.kind === "foreign")
				return observed(step.drift, { topic: topic.topic.name });

			const next = step.next.encode();
			if (await this.store.replaceEntry(address, step.current, next)) return [];

			step = reconciliation(await this.store.readEntry(address), own);
		}
	}

	private async topicDeclared(topic: Topic): Promise<boolean> {
		const entry = await this.store.readEntry({ kind: "topic", topic });
		return entry.kind === "present";
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<Declared> {
		const source = { topic: declaration.topic.name };
		const address = { kind: "topic", topic: declaration.topic } as const;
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
	): Promise<Declared> {
		const source = {
			topic: subscription.topic.name,
			namespace: subscription.namespace,
			subscription: subscription.name,
		};
		const address = { kind: "subscription", subscription } as const;
		const entry = await this.store.readEntry(address);
		const resource = await this.store.inspectPosition(subscription);
		if (
			subscription.delivery === DeliveryMode.Competing &&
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

function reconciliation(
	stored: StoredEntry,
	own: TopologyEntry,
): Reconciliation {
	if (stored.kind === "absent") return { kind: "create" };

	const recorded = TopologyEntry.decode(stored.bytes, "topic");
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
	return {
		kind: "declared",
		drift: [...driftOf(resource, source), ...observed(recordDrift, source)],
	};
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
