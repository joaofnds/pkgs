import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Retention } from "../domain/retention";
import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyLostError } from "../ports/topology-lost-error";
import {
	BrokerResource,
	PresentTopic,
	TopologyStore,
} from "../ports/topology-store";
import {
	DeclaredTopic,
	LOST,
	NOT_DECLARED,
	RETIRED,
	TopicOutcome,
} from "./entry-outcome";
import { topicEntry } from "./entry-ref";
import { driftFrom } from "./topology-drift";
import { TopologyRecord } from "./topology-record";

const RECONCILED: PresentTopic = Object.freeze({
	kind: "present",
	settings: [],
});

export class TopicDeclarer {
	constructor(
		private readonly store: TopologyStore,
		private readonly record: TopologyRecord,
	) {}

	async requireRecreatable(declaration: TopicDeclaration): Promise<void> {
		const recorded = await this.record.maybeReadableEntry(
			topicEntry(declaration.topic),
		);
		if (recorded === undefined) return;

		if (recorded.entry.owner !== declaration.owner) {
			throw new InvalidDeclarationError({
				field: "declare.recreate",
				requirement: `topics this namespace owns, and namespace "${recorded.entry.owner}" owns "${declaration.topic.name}"`,
			});
		}

		recorded.entry.requireSameStrategy(declaration);
	}

	async declare(declaration: TopicDeclaration): Promise<TopicOutcome> {
		const recorded = await this.record.maybeEntry(
			topicEntry(declaration.topic),
		);
		if (recorded === undefined) return this.first(declaration);

		return this.verified(declaration, recorded);
	}

	async createAhead({ topic, namespace }: Subscription): Promise<void> {
		await this.foundOrCreated(
			new TopicDeclaration({
				topic,
				owner: namespace,
				retention: Retention.DEFAULT,
			}),
		);
	}

	async verify(declaration: TopicDeclaration): Promise<TopicOutcome> {
		const recorded = await this.record.maybeEntry(
			topicEntry(declaration.topic),
		);
		if (recorded === undefined) return NOT_DECLARED;

		return this.verified(declaration, recorded);
	}

	async recreate(declaration: TopicDeclaration): Promise<TopicOutcome> {
		const reactivated = await this.record.reactivate(
			topicEntry(declaration.topic),
			(declaredAt) => TopicEntry.of(declaration, declaredAt),
		);
		if (!reactivated) return RETIRED;

		const resource = await this.foundOrCreated(declaration);
		if (resource.kind === "absent") return LOST;

		const recorded = await this.recorded(declaration);

		return declaredTopic(declaration, resource, recorded);
	}

	private async first(declaration: TopicDeclaration): Promise<TopicOutcome> {
		const resource = await this.foundOrCreated(declaration);
		if (resource.kind === "absent") return LOST;

		await this.store.reconcileTopic(declaration);

		const recorded = await this.recorded(declaration);
		const declared = declaredTopic(declaration, RECONCILED, recorded);
		if (declared.drift.length > 0) {
			await this.store.reconcileTopic(
				recorded.declarationOf(declaration.topic),
			);
		}

		return declared;
	}

	private async verified(
		declaration: TopicDeclaration,
		recorded: TopicEntry,
	): Promise<TopicOutcome> {
		if (recorded.state === "retired") return RETIRED;

		const resource = await this.store.inspectTopic(declaration);
		if (resource.kind === "absent") return LOST;

		return declaredTopic(declaration, resource, recorded);
	}

	private async foundOrCreated(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		const found = await this.store.inspectTopic(declaration);
		if (found.kind === "present") return found;

		return this.created(declaration);
	}

	private recorded(declaration: TopicDeclaration): Promise<TopicEntry> {
		return this.record.writeIfAbsent(
			topicEntry(declaration.topic),
			(declaredAt) => TopicEntry.of(declaration, declaredAt),
		);
	}

	private async created(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		try {
			return await this.store.createTopic(declaration);
		} catch (cause) {
			if (cause instanceof TopologyLostError) return { kind: "absent" };

			throw cause;
		}
	}
}

function declaredTopic(
	declaration: TopicDeclaration,
	resource: PresentTopic,
	recorded: TopicEntry,
): DeclaredTopic {
	return {
		kind: "declared",
		drift: driftFrom(resource, {
			address: topicEntry(declaration.topic).address,
			recorded,
			declared: TopicEntry.declaredBy(declaration),
		}),
		settings: recorded.settings,
	};
}
