import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { BrokerResource, TopologyStore } from "../ports/topology-store";

type DriftSource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
}

export class Declarer {
	constructor(private readonly store: TopologyStore) {}

	async declare(declaration: Declaration): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		const declared = new Set(
			declaration.topics.map((topic) => topic.topic.key()),
		);
		const drift: TopologyDriftObservation[] = [];
		const waiting: Subscription[] = [];

		for (const topic of declaration.topics)
			drift.push(...(await this.declareTopic(topic, declaredAt)));
		for (const subscription of declaration.subscriptions) {
			const topic = subscription.topic;
			if (!declared.has(topic.key()) && !(await this.topicDeclared(topic))) {
				waiting.push(subscription);
				continue;
			}

			drift.push(...(await this.declareSubscription(subscription, declaredAt)));
		}

		return { drift, waiting };
	}

	private async topicDeclared(topic: Topic): Promise<boolean> {
		const entry = await this.store.readEntry({ kind: "topic", topic });
		return entry.kind === "present";
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<readonly TopologyDriftObservation[]> {
		const resource = await this.store.inspectTopic(declaration);
		if (resource.kind === "absent") await this.store.createTopic(declaration);

		await this.store.createEntry(
			{ kind: "topic", topic: declaration.topic },
			TopologyEntry.forTopic(declaration, declaredAt).encode(),
		);
		return driftOf(resource, { topic: declaration.topic.name });
	}

	private async declareSubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<readonly TopologyDriftObservation[]> {
		const resource = await this.store.inspectPosition(subscription);
		if (resource.kind === "absent")
			await this.store.createPosition(subscription);

		await this.store.createEntry(
			{ kind: "subscription", subscription },
			TopologyEntry.forSubscription(subscription, declaredAt).encode(),
		);
		return driftOf(resource, {
			topic: subscription.topic.name,
			namespace: subscription.namespace,
			subscription: subscription.name,
		});
	}
}

function driftOf(
	resource: BrokerResource,
	source: DriftSource,
): readonly TopologyDriftObservation[] {
	if (resource.kind === "absent") return [];

	return resource.settings
		.filter((setting) => setting.declared !== setting.actual)
		.map((setting) => Object.freeze({ ...source, ...setting }));
}
