import { DeliveryMode } from "../domain/delivery-mode";
import { EventId } from "../domain/event-id";
import { ParkingAddress } from "../domain/parking-address";
import { Retention } from "../domain/retention";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopologyEntry } from "../domain/topology-entry";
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
	StoredEntry,
	TopologyEntryAddress,
} from "../ports/topology-store";
import { FakeGapTotals } from "./fake-gap-totals";
import { FakeGroup, GroupEntry, RemovedCount } from "./fake-group";
import { FakeParkings, Park } from "./fake-parkings";
import { FakePositions } from "./fake-positions";
import { FakeRecord, SubscriptionNames } from "./fake-record";
import { FakeTopics } from "./fake-topics";
import { PublishedMessage } from "./published-message";

export interface FakeServerOptions {
	readonly clock?: Clock;
	readonly capsTopicBytes?: boolean;
	readonly capsTopicEntries?: boolean;
}

/** Positions deleted from under the consumers reading them. */
export interface LostPositions {
	readonly affects: (sub: Subscription) => boolean;
	/** The one instance that lost its position, where the others kept theirs. */
	readonly instanceId?: string;
}

/** Everything a fake server holds, and what its brokers and a test do to it. */
export class FakeServerState {
	readonly published: PublishedMessage[] = [];
	readonly capsTopicBytes: boolean;
	readonly capsTopicEntries: boolean;
	private readonly clock?: Clock;
	private readonly topics: FakeTopics;
	private readonly topologyRecord = new FakeRecord();
	private readonly parkings = new FakeParkings(this.published);
	private readonly gapTotals = new FakeGapTotals();
	private readonly positions = new FakePositions((topic, entry) =>
		this.acknowledged(topic, entry),
	);
	private readonly lossListeners: ((lost: LostPositions) => void)[] = [];
	private sequence = 0;
	private positionCreateError: unknown;
	private positionDeleteError: unknown;
	private topicDeleteError: unknown;

	/** A server given a clock keeps its own time; one without answers with the clock of the instance that asks. */
	constructor(options: FakeServerOptions = {}) {
		this.clock = options.clock;
		this.capsTopicBytes = options.capsTopicBytes ?? true;
		this.capsTopicEntries = options.capsTopicEntries ?? true;
		this.topics = new FakeTopics({ capsEntries: this.capsTopicEntries });
	}

	nowMs(instanceClock: Clock): number {
		return (this.clock ?? instanceClock).now().getTime();
	}

	observeLosses(listener: (lost: LostPositions) => void): void {
		this.lossListeners.push(listener);
	}

	append(topic: Topic, body: Bytes, storedAtMs: number): void {
		this.record(topic, body);
		const entry = this.entry({ body, storedAtMs, route: "topic" });
		const groups = this.positions.groupsOf(topic);
		if (groups.length === 0 && this.topics.removesAcknowledged(topic)) return;

		this.topics.keep(topic, entry);
		for (const group of groups) group.owe(entry.id);
		for (const group of groups) group.offer(entry);
	}

	/** Records `body` at the destination. A parking record written here has no parking time, so no parking age removes it. */
	record(destination: Topic | ParkingAddress, body: Bytes): void {
		if (destination instanceof ParkingAddress) this.parkings.admit(destination);

		this.published.push(new PublishedMessage(destination, body));
	}

	/** Stores the dead letter of a delivery once, however often it is parked. */
	park(destination: ParkingAddress, frame: Bytes, park: Park): void {
		this.parkings.park(destination, frame, park);
	}

	/** Refuses every parking write of the subscription with `error`, as a server out of memory would, until the returned function lets them through again. */
	refuseParkingWith(
		subscription: Pick<SubscriptionAddress, "topic" | "namespace" | "name">,
		error: unknown,
	): () => void {
		return this.parkings.refuseWith(subscription, error);
	}

	/** Deletes the subscription's parking outside flume, with what it holds: a park fails with `ParkingLostError` and ends its consumer as lost, and the position reads as absent until a create of the position makes the parking again. */
	deleteParking(subscription: SubscriptionAddress): void {
		this.parkings.lose(subscription);
	}

	readEntry(address: TopologyEntryAddress): StoredEntry {
		return this.topologyRecord.read(address);
	}

	createEntry(address: TopologyEntryAddress, entry: Bytes): void {
		this.topologyRecord.create(address, entry);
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

	createTopic(topic: Topic, retention: Retention = Retention.DEFAULT): void {
		this.topics.create(topic, retention);
	}

	seedTopic(topic: Topic, settings: readonly BrokerSetting[]): void {
		this.topics.seed(topic, settings);
	}

	reconcileTopic(topic: Topic, retention: Retention): void {
		this.topics.reconcile(topic, retention);
	}

	isLost(topic: Topic): boolean {
		return this.topics.isLost(topic);
	}

	isFull(topic: Topic, body: Bytes): boolean {
		return this.topics.isFull(topic, body);
	}

	topicLength(topic: Topic): number {
		return this.topics.messages(topic).length;
	}

	/** Deletes the topic outside flume, and ends each consumer reading it as lost. */
	deleteTopic(topic: Topic): void {
		this.topics.delete(topic);
		this.losePositions((sub) => sub.topic.equals(topic));
	}

	failTopicDeletesWith(error: unknown): void {
		this.topicDeleteError = error;
	}

	deleteTopicByFlume(topic: Topic): void {
		if (this.topicDeleteError !== undefined) throw this.topicDeleteError;

		this.topologyRecord.forgetIndex(topic);
		this.gapTotals.forget(topic);
		this.deleteTopic(topic);
	}

	storedWithinWindow(topic: Topic, eventId: EventId, nowMs: number): boolean {
		return this.topics.storedWithinWindow(topic, eventId, nowMs);
	}

	/** Remembers `eventId` as stored on `topic` for the deduplication window its record entry holds. */
	markStored(topic: Topic, eventId: EventId, nowMs: number): void {
		const entry = this.readEntry({ kind: "topic", topic });
		if (entry.kind === "absent") return;

		const retention = TopologyEntry.decode(entry.bytes, "topic").retention;
		if (retention !== undefined)
			this.topics.markStored(
				topic,
				eventId,
				nowMs + retention.deduplicationWindowMs,
			);
	}

	/** Removes what the topic holds from before the cutoff, and adds each removal a subscription owed to its gap totals. */
	sweep(topic: Topic, cutoffMs: number): readonly SweptGap[] {
		const removed = new Set(
			this.topics
				.messages(topic)
				.filter(({ storedAtMs }) => storedAtMs < cutoffMs)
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

	/** Removes the subscription's messages parked before the cutoff, adds them to its expired parked totals, and returns how many it removed. */
	expireParked(subscription: SubscriptionAddress, cutoffMs: number): number {
		const expired = this.parkings.expire(subscription, cutoffMs);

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
				parked: this.parkings.count(group.sub),
			}));
	}

	inspectPosition(subscription: Subscription): PositionResource {
		const position = this.positions.inspect(subscription);
		const parkingLost = this.parkings.isLost(subscription);

		if (position.kind === "absent")
			return {
				kind: "absent",
				lost: parkingLost ? ["messages", "parking"] : ["messages"],
			};

		if (parkingLost) return { kind: "absent", lost: ["parking"] };

		return position;
	}

	/** Fails every create of a position with `error`, until the returned function lets them through again. */
	failPositionCreatesWith(error: unknown): () => void {
		this.positionCreateError = error;

		return () => {
			if (this.positionCreateError === error)
				this.positionCreateError = undefined;
		};
	}

	createPosition(subscription: Subscription, start: SubscriptionStart): void {
		const { topic } = subscription;
		if (this.positionCreateError !== undefined) throw this.positionCreateError;

		if (this.isLost(topic)) throw new TopologyLostError();

		this.parkings.restore(subscription);
		if (this.positions.has(subscription)) return;

		this.positions.create(subscription);
		if (start === "retained")
			this.positions.offer(subscription, this.topics.messages(topic));
	}

	seedPosition(
		subscription: Subscription,
		settings: readonly BrokerSetting[],
	): void {
		this.positions.seed(subscription, settings);
	}

	reconcilePosition(subscription: Subscription): void {
		this.positions.reconcile(subscription);
	}

	/** Deletes the position outside flume, and ends each consumer reading it as lost. */
	deletePosition(subscription: SubscriptionAddress): void {
		this.losePositions((sub) => sub.key() === subscription.key());
	}

	failPositionDeletesWith(error: unknown): void {
		this.positionDeleteError = error;
	}

	deletePositionByFlume(subscription: SubscriptionAddress): void {
		if (this.positionDeleteError !== undefined) throw this.positionDeleteError;

		this.parkings.empty(subscription);
		this.deletePosition(subscription);
	}

	group(sub: Subscription, instanceId: string): FakeGroup {
		return this.positions.group(sub, instanceId);
	}

	/** Forgets the broadcast position an instance deletes as its own consumer stops. */
	leavePosition(position: InstancePosition): void {
		this.positions.leave(position);
	}

	instancePositions(topic: Topic, nowMs: number): readonly ObservedPosition[] {
		return this.positions.observed(topic, nowMs);
	}

	/** Deletes one instance's broadcast position, and ends the consumer reading it as lost. */
	deleteInstancePosition(position: InstancePosition): void {
		const { subscription, instanceId } = position;

		this.positions.deleteInstance(position);
		this.report({
			affects: (sub) => sub.key() === subscription.key(),
			instanceId,
		});
	}

	/** Whether the instance's broadcast position was ever removed, by flume or by another instance that found it dead, though the instance may have created it again since. */
	instancePositionRemoved(position: InstancePosition): boolean {
		return this.positions.wasRemoved(position);
	}

	pendingDeliveries(
		subscription: SubscriptionAddress,
		instanceId?: string,
	): number {
		return this.positions.pending(subscription, instanceId);
	}

	/** Moves the page's parked entries that `rules` choose to the subscription's group as new entries. */
	redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		storedAtMs: number,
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

			this.parkings.remove(parked);
			this.positions.routeRedriven(
				subscription,
				this.entry({ body: choice.envelope, storedAtMs, route: "redrive" }),
			);
		}

		return {
			moved: entries.length - skipped.length,
			skipped,
			last: entries.at(-1)?.position,
		};
	}

	/** Lists the subscription's parking records, each at its index among everything published. */
	parkedEntries(
		subscription: SubscriptionAddress,
		page: ParkingPage,
	): readonly ParkedEntry[] {
		return this.parkings.entries(subscription, page);
	}

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): readonly PublishedMessage[] {
		const key = (
			typeof destination === "string" ? new Topic(destination) : destination
		).key();

		return this.published.filter((m) => m.destination.key() === key);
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
