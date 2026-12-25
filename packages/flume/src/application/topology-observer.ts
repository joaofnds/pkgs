import { Subscription } from "../domain/subscription";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry, TopicSettings } from "../domain/topic-entry";
import { Declaration } from "../ports/declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyEntryAddress, TopologyStore } from "../ports/topology-store";
import { subscriptionEntry, topicEntry } from "./entry-ref";
import { sourceOf } from "./entry-source";
import { SubscriptionTerms } from "./recorded-settings";
import { recordedTerms } from "./recorded-terms";
import { driftFrom } from "./topology-drift";
import { TopologyObservation, UnreadEntry } from "./topology-observation";
import { TopologyRecord } from "./topology-record";

interface EntryReading {
	readonly drift: readonly TopologyDriftObservation[];
	readonly retired: boolean;
	readonly retention?: TopicSettings;
	readonly terms?: SubscriptionTerms;
}

interface ObservedEntry {
	readonly address: TopologyEntryAddress;
	readonly key: string;
	readonly read: () => Promise<EntryReading>;
}

export class TopologyObserver {
	private readonly record: TopologyRecord;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
	}

	async observe(
		declaration: Declaration,
		emitted: readonly Topic[],
	): Promise<TopologyObservation> {
		const entries = [
			...declaration.topics.map((topic) => this.topic(topic)),
			...declaration.subscriptions.map((subscription) =>
				this.subscription(subscription),
			),
			...undeclaredTopics(declaration, emitted).map((topic) =>
				this.undeclaredTopic(topic),
			),
		];
		const drift: TopologyDriftObservation[] = [];
		const unread: UnreadEntry[] = [];
		const retired: TopologyEntryAddress[] = [];
		const terms = new Map<string, SubscriptionTerms>();
		const retentions = new Map<string, TopicSettings>();

		for (const { address, key, read } of entries) {
			try {
				const reading = await read();

				drift.push(...reading.drift);
				if (reading.retired) retired.push(address);
				if (reading.terms) terms.set(key, reading.terms);
				if (reading.retention) retentions.set(key, reading.retention);
			} catch (cause) {
				unread.push({ address, source: sourceOf(address), cause });
			}
		}

		return { drift, unread, retired, terms, retentions };
	}

	private topic(declaration: TopicDeclaration): ObservedEntry {
		const ref = topicEntry(declaration.topic);
		return {
			address: ref.address,
			key: declaration.topic.name,
			read: async () => {
				const resource = await this.store.inspectTopic(declaration);
				const recorded = await this.record.maybeEntry(ref);
				const declared = TopicEntry.declaredBy(declaration);

				return {
					drift: driftFrom(resource, {
						address: ref.address,
						recorded,
						declared,
					}),
					retired: recorded?.state === "retired",
					retention: recorded?.settings,
				};
			},
		};
	}

	private subscription(subscription: Subscription): ObservedEntry {
		const ref = subscriptionEntry(subscription);
		return {
			address: ref.address,
			key: subscription.key(),
			read: async () => {
				const position = await this.store.inspectPosition(subscription);
				const recorded = await this.record.maybeEntry(ref);
				const declared = SubscriptionEntry.declaredBy(subscription);

				return {
					drift: driftFrom(position, {
						address: ref.address,
						recorded,
						declared,
					}),
					retired: recorded?.state === "retired",
					terms: recorded && recordedTerms(position, recorded),
				};
			},
		};
	}

	private undeclaredTopic(topic: Topic): ObservedEntry {
		const ref = topicEntry(topic);
		return {
			address: ref.address,
			key: topic.name,
			read: async () => {
				const recorded = await this.record.maybeEntry(ref);
				return {
					drift: [],
					retired: recorded?.state === "retired",
					retention: recorded?.settings,
				};
			},
		};
	}
}

function undeclaredTopics(
	declaration: Declaration,
	emitted: readonly Topic[],
): readonly Topic[] {
	const declared = new Set(declaration.topics.map(({ topic }) => topic.name));
	const used = new Map(
		[...declaration.subscriptions.map(({ topic }) => topic), ...emitted].map(
			(topic) => [topic.name, topic],
		),
	);

	return Array.from(used.values()).filter((topic) => !declared.has(topic.name));
}
