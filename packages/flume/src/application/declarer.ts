import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { BrokerResource, TopologyStore } from "../ports/topology-store";

type DriftSource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export class Declarer {
	constructor(private readonly store: TopologyStore) {}

	async declare(
		declaration: Declaration,
	): Promise<readonly TopologyDriftObservation[]> {
		const declaredAt = await this.store.serverTime();
		const drift: TopologyDriftObservation[] = [];

		for (const topic of declaration.topics)
			drift.push(...(await this.declareTopic(topic, declaredAt)));
		for (const subscription of declaration.subscriptions)
			drift.push(...(await this.declareSubscription(subscription, declaredAt)));

		return drift;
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
