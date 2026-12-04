import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import { TopologyStore } from "../ports/topology-store";

export class Declarer {
	constructor(private readonly store: TopologyStore) {}

	async declare(declaration: Declaration): Promise<void> {
		const declaredAt = await this.store.serverTime();

		for (const topic of declaration.topics)
			await this.declareTopic(topic, declaredAt);
		for (const subscription of declaration.subscriptions)
			await this.declareSubscription(subscription, declaredAt);
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<void> {
		const resource = await this.store.inspectTopic(declaration);
		if (resource.kind === "absent") await this.store.createTopic(declaration);

		await this.store.createEntry(
			{ kind: "topic", topic: declaration.topic },
			TopologyEntry.forTopic(declaration, declaredAt).encode(),
		);
	}

	private async declareSubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<void> {
		const resource = await this.store.inspectPosition(subscription);
		if (resource.kind === "absent")
			await this.store.createPosition(subscription);

		await this.store.createEntry(
			{ kind: "subscription", subscription },
			TopologyEntry.forSubscription(subscription, declaredAt).encode(),
		);
	}
}
