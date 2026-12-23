import { DeliveryMode } from "../domain/delivery-mode";
import { EventId } from "../domain/event-id";
import { Retention } from "../domain/retention";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicEntry } from "../domain/topic-entry";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import {
	ParkedEntry,
	ParkingPage,
	RedriveOutcome,
	RedriveRules,
} from "../ports/parking-store";
import {
	InstancePosition,
	LostResource,
	ObservedPosition,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweptGap,
} from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import {
	BrokerResource,
	BrokerSetting,
	EntryReplacement,
	PositionResource,
	PresentPosition,
	PresentTopic,
	StoredEntry,
	TopologyEntryAddress,
} from "../ports/topology-store";
import { FakeGapTotals } from "./fake-gap-totals";
import { FakeGroup, GroupEntry, RemovedCount } from "./fake-group";
import { FakeParkings, Park } from "./fake-parkings";
import { FakePositions, PositionAddress } from "./fake-positions";
import { FakeRecord, SubscriptionNames } from "./fake-record";
import { FakeTopics } from "./fake-topics";
import { PublishedMessage } from "./published-message";

export interface FakeServerOptions {
	readonly clock?: Clock;
	readonly capsTopicBytes?: boolean;
	readonly capsTopicEntries?: boolean;
}

export interface LostPositions {
	readonly affects: (sub: Subscription) => boolean;
	readonly instanceId?: string;
}

export class FakeServerState {
	readonly capsTopicBytes: boolean;
	readonly capsTopicEntries: boolean;
	private readonly publishes: PublishedMessage[] = [];
	private readonly topics: FakeTopics;
	private readonly topologyRecord = new FakeRecord();
	private readonly parkings = new FakeParkings();
	private readonly gapTotals = new FakeGapTotals();
	private readonly positions = new FakePositions((topic, entry) =>
		this.acknowledged(topic, entry),
	);
	private readonly lossListeners: ((lost: LostPositions) => void)[] = [];
	private clock?: Clock;
	private sequence = 0;
	private positionCreateError: unknown;
	private positionDeleteError: unknown;
	private topicDeleteError: unknown;

	constructor(private readonly options: FakeServerOptions = {}) {
		this.clock = options.clock;
		this.capsTopicBytes = options.capsTopicBytes ?? true;
		this.capsTopicEntries = options.capsTopicEntries ?? true;
		this.topics = new FakeTopics({
			capsBytes: this.capsTopicBytes,
			capsEntries: this.capsTopicEntries,
		});
	}

	get published(): readonly PublishedMessage[] {
		return this.publishes;
	}

	reset(): void {
		this.publishes.length = 0;
		this.topics.reset();
		this.topologyRecord.reset();
		this.parkings.reset();
		this.gapTotals.reset();
		this.positions.reset();
		this.lossListeners.length = 0;
		this.clock = this.options.clock;
		this.sequence = 0;
		this.positionCreateError = undefined;
		this.positionDeleteError = undefined;
		this.topicDeleteError = undefined;
	}

	adoptClock(instanceClock: Clock): Clock {
		this.clock ??= instanceClock;

		return this.clock;
	}

	observeLosses(listener: (lost: LostPositions) => void): void {
		this.lossListeners.push(listener);
	}

	append(topic: Topic, body: Bytes, storedAtServerMs: number): void {
		this.record(topic, body);

		const entry = this.entry({ body, storedAtServerMs, route: "topic" });
		const groups = this.positions.groupsOf(topic);
		if (groups.length === 0 && this.topics.removesAcknowledged(topic)) return;

		this.topics.keep(topic, entry);

		for (const group of groups) group.owe(entry.id);

		for (const group of groups) group.offer(entry);
	}

	record(topic: Topic, body: Bytes): void {
		this.publishes.push(new PublishedMessage(topic, body));
	}

	recordParked(subscription: SubscriptionAddress, body: Bytes): void {
		this.parkings.record(subscription, body);
	}

	park(subscription: SubscriptionAddress, frame: Bytes, park: Park): void {
		this.parkings.park(subscription, frame, park);
	}

	refuseParkingWith(
		subscription: Pick<SubscriptionAddress, "topic" | "namespace" | "name">,
		error: unknown,
	): () => void {
		return this.parkings.refuseWith(subscription, error);
	}

	deleteParking(subscription: SubscriptionAddress): void {
		this.parkings.lose(subscription);
	}

	readEntry(address: TopologyEntryAddress): StoredEntry {
		return this.topologyRecord.read(address);
	}

	createEntry(address: TopologyEntryAddress, entry: Bytes): Bytes {
		return this.topologyRecord.create(address, entry);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		replacement: EntryReplacement,
	): boolean {
		return this.topologyRecord.replace(address, replacement);
	}

	loseNextEntryReplacement(): void {
		this.topologyRecord.loseNextReplacement();
	}

	topicEntry(topic: string): unknown {
		return this.topologyRecord.topicEntry(topic);
	}

	subscriptionEntry(names: SubscriptionNames): unknown {
		return this.topologyRecord.subscriptionEntry(names);
	}

	seedIndexMember(subscription: SubscriptionAddress): void {
		this.topologyRecord.index(subscription);
	}

	listSubscriptions(topic: Topic): readonly SubscriptionAddress[] {
		return this.topologyRecord.indexed(topic);
	}

	inspectTopic(topic: Topic): BrokerResource {
		return this.topics.inspect(topic);
	}

	createTopic(
		topic: Topic,
		retention: Retention = Retention.DEFAULT,
	): PresentTopic {
		return this.topics.create(topic, retention);
	}

	seedTopic(topic: Topic, settings: readonly BrokerSetting[]): void {
		this.topics.seed(topic, settings);
	}

	reconcileTopic(topic: Topic, retention: Retention): void {
		this.topics.reconcile(topic, retention);
	}

	hasTopic(topic: Topic): boolean {
		return this.topics.has(topic);
	}

	isFull(topic: Topic, body: Bytes): boolean {
		return this.topics.isFull(topic, body);
	}

	topicLength(topic: Topic): number {
		return this.topics.messages(topic).length;
	}

	deleteTopic(topic: Topic): void {
		this.topics.delete(topic);
		this.losePositions((sub) => sub.topic.equals(topic));
	}

	failTopicDeletesWith(error: unknown): () => void {
		this.topicDeleteError = error;

		return () => {
			if (this.topicDeleteError === error) this.topicDeleteError = undefined;
		};
	}

	deleteTopicByFlume(topic: Topic): void {
		if (this.topicDeleteError !== undefined) throw this.topicDeleteError;

		this.gapTotals.forget(topic);
		this.deleteTopic(topic);
	}

	storedWithinWindow(topic: Topic, eventId: EventId, nowMs: number): boolean {
		return this.topics.storedWithinWindow(topic, eventId, nowMs);
	}

	markStored(topic: Topic, eventId: EventId, nowMs: number): void {
		const stored = this.readEntry({ kind: "topic", topic });
		if (stored.kind === "absent") return;

		const { settings } = TopicEntry.decode(stored.bytes);

		this.topics.markStored(
			topic,
			eventId,
			nowMs + settings.deduplicationWindowMs,
		);
	}

	sweep(topic: Topic, cutoffServerMs: number): readonly SweptGap[] {
		const removed = new Set(
			this.topics
				.messages(topic)
				.filter(({ storedAtServerMs }) => storedAtServerMs < cutoffServerMs)
				.map(({ id }) => id),
		);
		const swept: SweptGap[] = [];

		this.topics.remove(topic, removed);

		for (const group of this.positions.groupsOf(topic)) {
			const count = group.remove(removed);

			this.gapTotals.removed(group.sub, count);
			swept.push(...sweptGaps(new SubscriptionAddress(group.sub), count));
		}

		return swept;
	}

	expireParked(
		subscription: SubscriptionAddress,
		cutoffServerMs: number,
	): number {
		const expired = this.parkings.expire(subscription, cutoffServerMs);

		this.gapTotals.expired(subscription, expired);

		return expired;
	}

	lost(subscription: SubscriptionAddress, resource: LostResource): void {
		this.gapTotals.lost(subscription, resource);
	}

	gaps(topic: Topic): readonly SubscriptionGaps[] {
		return this.gapTotals.of(topic);
	}

	backlog(topic: Topic): readonly SubscriptionBacklog[] {
		return this.positions
			.groupsOf(topic)
			.filter(({ sub }) => sub.delivery === DeliveryMode.Competing)
			.map((group) => ({
				subscription: new SubscriptionAddress(group.sub),
				lag: group.undelivered,
				parked: this.parkings.frames(group.sub).length,
			}));
	}

	inspectPosition(
		subscription: Subscription,
		instanceId?: string,
	): PositionResource {
		const position = this.positions.inspect({ subscription, instanceId });
		const parkingLost = this.parkings.isLost(subscription);

		if (position.kind === "absent")
			return {
				kind: "absent",
				lost: parkingLost ? ["messages", "parking"] : ["messages"],
			};

		if (parkingLost) return { kind: "absent", lost: ["parking"] };

		return position;
	}

	failPositionCreatesWith(error: unknown): () => void {
		this.positionCreateError = error;

		return () => {
			if (this.positionCreateError === error)
				this.positionCreateError = undefined;
		};
	}

	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
		instanceId?: string,
	): PresentPosition {
		const { topic, delivery } = subscription;
		const position = { subscription, instanceId };

		if (this.positionCreateError !== undefined) throw this.positionCreateError;

		if (!this.hasTopic(topic))
			throw new TopologyLostError({ lost: ["messages"] });

		this.parkings.restore(subscription);

		const found = this.positions.inspect(position);
		if (found.kind === "present") return found;

		const owesRetained =
			start === "retained" && delivery === DeliveryMode.Competing;

		return this.positions.create(
			position,
			owesRetained ? this.topics.messages(topic) : [],
		);
	}

	seedPosition(
		subscription: Subscription,
		settings: readonly BrokerSetting[],
		instanceId?: string,
	): void {
		this.positions.seed({ subscription, instanceId }, settings);
	}

	reconcilePosition(subscription: Subscription, instanceId?: string): void {
		this.positions.reconcile({ subscription, instanceId });
	}

	deletePosition(subscription: SubscriptionAddress): void {
		this.losePositions((sub) => sub.key() === subscription.key());
	}

	failPositionDeletesWith(error: unknown): () => void {
		this.positionDeleteError = error;

		return () => {
			if (this.positionDeleteError === error)
				this.positionDeleteError = undefined;
		};
	}

	deletePositionByFlume(subscription: SubscriptionAddress): void {
		if (this.positionDeleteError !== undefined) throw this.positionDeleteError;

		this.parkings.empty(subscription);
		this.positions.forgetRedriven(subscription);
		this.deletePosition(subscription);
	}

	groupOf(position: PositionAddress): FakeGroup | undefined {
		return this.positions.groupOf(position);
	}

	leavePosition(position: InstancePosition): void {
		this.positions.leave(position);
	}

	instancePositions(topic: Topic, nowMs: number): readonly ObservedPosition[] {
		return this.positions.observed(topic, nowMs);
	}

	deleteInstancePosition(position: InstancePosition): void {
		const { subscription, instanceId } = position;

		this.positions.deleteInstance(position);
		this.report({
			affects: (sub) => sub.key() === subscription.key(),
			instanceId,
		});
	}

	instancePositionRemoved(position: InstancePosition): boolean {
		return this.positions.wasRemoved(position);
	}

	pendingDeliveries(
		subscription: SubscriptionAddress,
		instanceId?: string,
	): number {
		return this.positions.pending({ subscription, instanceId });
	}

	redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		storedAtServerMs: number,
	): RedriveOutcome {
		rules.admit({
			topic: this.readEntry({ kind: "topic", topic: subscription.topic }),
			subscription: this.readEntry({ kind: "subscription", subscription }),
		});

		const entries = this.parkings.entries(subscription, page);
		const skipped: ParkedEntry[] = [];

		for (const parked of entries) {
			const choice = rules.choose(parked);
			if (choice.kind === "skip") {
				skipped.push(parked);
				continue;
			}

			this.parkings.remove(subscription, parked);
			this.positions.routeRedriven(
				subscription,
				this.entry({
					body: choice.envelope,
					storedAtServerMs,
					route: "redrive",
				}),
			);
		}

		return { moved: entries.length - skipped.length, skipped };
	}

	parkedEntries(
		subscription: SubscriptionAddress,
		page: ParkingPage,
	): readonly ParkedEntry[] {
		return this.parkings.entries(subscription, page);
	}

	publishedTo(topic: Topic | string): readonly PublishedMessage[] {
		const stored = typeof topic === "string" ? new Topic(topic) : topic;

		return this.publishes.filter((message) => message.topic.equals(stored));
	}

	parkedBy(subscription: SubscriptionAddress): readonly Bytes[] {
		return this.parkings.frames(subscription);
	}

	private entry(entry: Omit<GroupEntry, "id">): GroupEntry {
		this.sequence += 1;

		return { id: `${this.sequence}`, ...entry };
	}

	private acknowledged(topic: Topic, entry: GroupEntry): void {
		if (entry.route !== "topic" || !this.topics.removesAcknowledged(topic))
			return;

		const owed = this.positions
			.groupsOf(topic)
			.some((group) => group.owes(entry.id));
		if (!owed) this.topics.remove(topic, new Set([entry.id]));
	}

	private losePositions(affects: (sub: Subscription) => boolean): void {
		this.positions.delete(affects);
		this.report({ affects });
	}

	private report(lost: LostPositions): void {
		for (const listener of this.lossListeners) listener(lost);
	}
}

function sweptGaps(
	subscription: SubscriptionAddress,
	{ neverDelivered, removedWhilePending }: RemovedCount,
): readonly SweptGap[] {
	const counts: SweptGap[] = [
		{
			subscription,
			cause: "never-delivered",
			count: neverDelivered,
			bound: "exact",
		},
		{
			subscription,
			cause: "removed-while-pending",
			count: removedWhilePending,
			bound: "exact",
		},
	];

	return counts.filter(({ count }) => count > 0);
}
