import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import {
	BrokerResource,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import {
	DeclaredEntry,
	EndedEntry,
	LOST,
	NOT_DECLARED,
	RETIRED,
} from "./declaration-settlement";
import { sourceOf } from "./entry-source";
import { driftFrom } from "./topology-drift";
import { TopologyRecord } from "./topology-record";

/** Declares or verifies one topic: its stream and its record entry. */
export class TopicDeclarer {
	constructor(
		private readonly store: TopologyStore,
		private readonly record: TopologyRecord,
	) {}

	async requireRecreatable(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<void> {
		const recorded = await this.record.readable(addressOf(declaration));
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

	async declare(
		declaration: TopicDeclaration,
		declaredAt: number,
		{ recreating }: { readonly recreating: boolean },
	): Promise<DeclaredEntry | EndedEntry> {
		const address = addressOf(declaration);
		const own = TopologyEntry.forTopic(declaration, declaredAt);
		const held = await this.record.read(address);
		if (
			held?.entry.state === "retired" &&
			!(recreating && (await this.record.reactivate(address, held, own)))
		)
			return RETIRED;

		const inspected = await this.store.inspectTopic(declaration);
		if (!recreating && held !== undefined && inspected.kind === "absent")
			return LOST;

		const resource =
			inspected.kind === "absent" ? await this.created(declaration) : inspected;
		const recorded = await this.record.write(address, own);

		return declared(resource, { address, recorded, own });
	}

	async verify(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<DeclaredEntry | EndedEntry> {
		const address = addressOf(declaration);
		const recorded = await this.record.topic(declaration.topic);
		if (recorded === undefined) return NOT_DECLARED;

		if (recorded.state === "retired") return RETIRED;

		const resource = await this.store.inspectTopic(declaration);
		const own = TopologyEntry.forTopic(declaration, declaredAt);

		return declared(resource, { address, recorded, own });
	}

	private async created(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		await this.store.createTopic(declaration);

		return this.store.inspectTopic(declaration);
	}
}

interface TopicEntries {
	readonly address: TopologyEntryAddress;
	readonly recorded: TopologyEntry;
	readonly own: TopologyEntry;
}

function addressOf(declaration: TopicDeclaration): TopologyEntryAddress {
	return { kind: "topic", topic: declaration.topic };
}

function declared(
	resource: BrokerResource,
	{ address, recorded, own }: TopicEntries,
): DeclaredEntry {
	return {
		kind: "declared",
		drift: driftFrom(
			resource,
			recorded.differencesFrom(own),
			sourceOf(address),
		),
		topicRetention: recorded.retention,
	};
}
