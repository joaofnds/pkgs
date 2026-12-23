import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyLostError } from "../ports/topology-lost-error";
import {
	BrokerResource,
	PresentTopic,
	TopologyStore,
} from "../ports/topology-store";
import {
	LOST,
	NOT_DECLARED,
	RETIRED,
	TopicSettlement,
} from "./declaration-settlement";
import { topicEntry } from "./entry-ref";
import { driftFrom } from "./topology-drift";
import { TopologyRecord } from "./topology-record";

export class TopicDeclarer {
	constructor(
		private readonly store: TopologyStore,
		private readonly record: TopologyRecord,
	) {}

	async requireRecreatable(declaration: TopicDeclaration): Promise<void> {
		const recorded = await this.record.readable(topicEntry(declaration.topic));
		if (recorded === undefined) return;

		if (recorded.owner !== declaration.owner)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `topics this namespace owns, and ${declaration.topic.name} is owned by ${recorded.owner}`,
			});

		recorded.requireSameStrategy(TopicEntry.settingsOf(declaration));
	}

	async declare(declaration: TopicDeclaration): Promise<TopicSettlement> {
		const recorded = await this.record.entry(topicEntry(declaration.topic));
		if (recorded === undefined) return this.foundOrCreated(declaration);

		return this.verified(declaration, recorded);
	}

	async verify(declaration: TopicDeclaration): Promise<TopicSettlement> {
		const recorded = await this.record.entry(topicEntry(declaration.topic));
		if (recorded === undefined) return NOT_DECLARED;

		return this.verified(declaration, recorded);
	}

	async recreate(declaration: TopicDeclaration): Promise<TopicSettlement> {
		const reactivated = await this.record.reactivate(
			topicEntry(declaration.topic),
			(declaredAt) => TopicEntry.of(declaration, declaredAt),
		);
		if (!reactivated) return RETIRED;

		return this.foundOrCreated(declaration);
	}

	private async verified(
		declaration: TopicDeclaration,
		recorded: TopicEntry,
	): Promise<TopicSettlement> {
		if (recorded.state === "retired") return RETIRED;

		const resource = await this.store.inspectTopic(declaration);
		if (resource.kind === "absent") return LOST;

		return declared(declaration, resource, recorded);
	}

	private async foundOrCreated(
		declaration: TopicDeclaration,
	): Promise<TopicSettlement> {
		const found = await this.store.inspectTopic(declaration);
		const resource =
			found.kind === "present" ? found : await this.created(declaration);
		if (resource.kind === "absent") return LOST;

		const recorded = await this.record.writeIfAbsent(
			topicEntry(declaration.topic),
			(declaredAt) => TopicEntry.of(declaration, declaredAt),
		);

		return declared(declaration, resource, recorded);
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

function declared(
	declaration: TopicDeclaration,
	resource: PresentTopic,
	recorded: TopicEntry,
): TopicSettlement {
	return {
		kind: "declared",
		drift: driftFrom(resource, {
			address: topicEntry(declaration.topic).address,
			recorded,
			own: TopicEntry.settingsOf(declaration),
		}),
		retention: recorded.settings,
	};
}
