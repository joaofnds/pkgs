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

/** Reads what the record and the broker hold now for an instance that runs, and changes neither. */
export class TopologyObserver {
	private readonly record: TopologyRecord;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
	}

	/** Reads the entries of `declaration`, and of each topic it subscribes to or `emitted` names but does not declare for their retention and retirement alone. */
	async observe(
		declaration: Declaration,
		emitted: readonly Topic[],
	): Promise<TopologyObservation> {
		const declaredAt = await this.store.serverTime();
		const entries = [
			...declaration.topics.map((topic) => this.topic(topic, declaredAt)),
			...declaration.subscriptions.map((subscription) =>
				this.subscription(subscription, declaredAt),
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

	private topic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): ObservedEntry {
		const ref = topicEntry(declaration.topic);
		const { address } = ref;

		return {
			address,
			key: declaration.topic.key(),
			read: async () => {
				const resource = await this.store.inspectTopic(declaration);
				const recorded = await this.record.readable(ref);
				const own = TopicEntry.of(declaration, declaredAt);

				return {
					drift: driftFrom(resource, { address, recorded, own }),
					retired: recorded?.state === "retired",
					retention: recorded?.settings,
				};
			},
		};
	}

	private subscription(
		subscription: Subscription,
		declaredAt: number,
	): ObservedEntry {
		const ref = subscriptionEntry(subscription);
		const { address } = ref;

		return {
			address,
			key: subscription.key(),
			read: async () => {
				const position = await this.store.inspectPosition(subscription);
				const recorded = await this.record.readable(ref);
				const own = SubscriptionEntry.of(subscription, declaredAt);

				return {
					drift: driftFrom(position, { address, recorded, own }),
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
			key: topic.key(),
			read: async () => {
				const recorded = await this.record.entry(ref);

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
	const declared = new Set(declaration.topics.map(({ topic }) => topic.key()));
	const used = new Map(
		[...declaration.subscriptions.map(({ topic }) => topic), ...emitted].map(
			(topic) => [topic.key(), topic],
		),
	);

	return [...used.values()].filter((topic) => !declared.has(topic.key()));
}
