import { DeliveryMode } from "../domain/delivery-mode";
import { EventId } from "../domain/event-id";
import { ParkingAddress } from "../domain/parking-address";
import { Retention } from "../domain/retention";
import { Subscription } from "../domain/subscription";
import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopologyEntry } from "../domain/topology-entry";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import { FlumeInstance } from "../ports/flume-instance";
import { ParkingLostError } from "../ports/parking-lost-error";
import {
	ParkedEntry,
	ParkingPage,
	RedriveOutcome,
	RedriveRules,
	unlistedPosition,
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
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeGroup, GroupEntry, RemovedCount } from "./fake-group";
import { PublishedMessage } from "./published-message";

/** The key of the group one instance reads a broadcast subscription through. */
export function instancePositionKey({
	subscription,
	instanceId,
}: InstancePosition): string {
	return JSON.stringify([subscription.key(), instanceId]);
}

interface Position {
	readonly subscription: Subscription;
	readonly settings: readonly BrokerSetting[];
}

/** A subscription as the names its record entry is stored under. */
export interface SubscriptionNames {
	readonly topic: string;
	readonly namespace: string;
	readonly name: string;
}

export class FakeServer {
	readonly published: PublishedMessage[] = [];
	private readonly groups = new Map<string, FakeGroup>();
	private readonly removedGroups = new Set<string>();
	private readonly brokers = new Map<string, FakeBroker>();
	private readonly entries = new Map<string, Bytes>();
	private readonly topics = new Map<string, readonly BrokerSetting[]>();
	private readonly retentions = new Map<string, Retention>();
	private readonly positions = new Map<string, Position>();
	private readonly lostTopics = new Set<string>();
	private readonly held = new Map<string, GroupEntry[]>();
	private sequence = 0;
	private positionCreateError: unknown;
	private positionDeleteError: unknown;
	private topicDeleteError: unknown;
	private readonly indexes = new Map<
		string,
		Map<string, SubscriptionAddress>
	>();
	private replacementsToLose = 0;
	private readonly parkingRefusals = new Map<string, { error: unknown }>();
	private readonly lostParkings = new Set<string>();
	private readonly parkedDeliveries = new Map<string, Set<string>>();
	private readonly parkingStarts = new Map<string, number>();
	private readonly redrivenPositions = new Set<number>();
	private readonly parkedAt = new Map<number, number>();
	private readonly expiredPositions = new Set<number>();
	private readonly redriveRoutes = new Map<string, GroupEntry[]>();
	private readonly gapTotals = new Map<string, SubscriptionGaps>();
	private readonly emitMarkers = new Map<string, number>();
	private readonly clock?: Clock;
	readonly capsTopicBytes: boolean;
	readonly capsTopicEntries: boolean;

	/** A server given a clock keeps its own time; one without answers with the clock of the instance that asks. */
	constructor(
		options: {
			readonly clock?: Clock;
			readonly capsTopicBytes?: boolean;
			readonly capsTopicEntries?: boolean;
		} = {},
	) {
		this.clock = options.clock;
		this.capsTopicBytes = options.capsTopicBytes ?? true;
		this.capsTopicEntries = options.capsTopicEntries ?? true;
	}

	readonly connect = (instance: FlumeInstance): FakeBroker => {
		if (this.brokers.has(instance.id))
			throw new FakeBrokerMisuseError("instance-connected", instance.id);

		const broker = new FakeBroker(instance, this);
		this.brokers.set(instance.id, broker);
		return broker;
	};

	broker(instanceId: string): FakeBroker {
		const broker = this.brokers.get(instanceId);
		if (!broker)
			throw new FakeBrokerMisuseError("instance-not-connected", instanceId);

		return broker;
	}

	nowMs(instanceClock: Clock): number {
		return (this.clock ?? instanceClock).now().getTime();
	}

	append(topic: Topic, body: Bytes, storedAtMs: number): void {
		this.record(topic, body);
		this.sequence += 1;
		const entry: GroupEntry = {
			id: `${this.sequence}`,
			body,
			storedAtMs,
			route: "topic",
		};
		const groups = [...this.groups.values()].filter((group) =>
			group.sub.topic.equals(topic),
		);
		const strategy = this.retentions.get(topic.name)?.strategy;
		if (groups.length === 0 && strategy === "untilAcknowledged") return;

		this.held.set(topic.name, [...(this.held.get(topic.name) ?? []), entry]);
		for (const group of groups) group.owe(entry.id);
		for (const group of groups) group.offer(entry);
	}

	/** Stores the dead letter of `delivery` once: a park of a delivery the parking already holds stores nothing, as a broker that deduplicates parks by message ID does. */
	park(
		destination: ParkingAddress,
		frame: Bytes,
		{ delivery, parkedAtMs }: { delivery: string; parkedAtMs: number },
	): void {
		this.acceptParkingWrite(destination);
		const key = parkingKey(destination);
		const parked = this.parkedDeliveries.get(key) ?? new Set<string>();
		if (parked.has(delivery)) return;

		parked.add(delivery);
		this.parkedDeliveries.set(key, parked);
		this.parkedAt.set(this.published.length, parkedAtMs);
		this.published.push(new PublishedMessage(destination, frame));
	}

	/** Records `body` at the destination. A parking record written here has no parking time, so no parking age removes it. */
	record(destination: Topic | ParkingAddress, body: Bytes): void {
		if (destination instanceof ParkingAddress)
			this.acceptParkingWrite(destination);

		this.published.push(new PublishedMessage(destination, body));
	}

	/** Refuses every parking write of the subscription with `error`, as a server out of memory would, until the returned function lets them through again. */
	refuseParkingWith(
		subscription: Pick<SubscriptionAddress, "topic" | "namespace" | "name">,
		error: unknown,
	): () => void {
		const key = subscriptionKey(subscription);
		const refusal = { error };
		this.parkingRefusals.set(key, refusal);

		return () => {
			if (this.parkingRefusals.get(key) === refusal)
				this.parkingRefusals.delete(key);
		};
	}

	/** Deletes the subscription's parking outside flume, with what it holds: a park fails with `ParkingLostError` and ends its consumer as lost, and the position reads as absent until a create of the position makes the parking again. */
	deleteParking(subscription: SubscriptionAddress): void {
		const key = subscriptionKey(subscription);
		this.lostParkings.add(key);
		this.parkedDeliveries.delete(key);
		this.parkingStarts.set(key, this.published.length);
	}

	private acceptParkingWrite(destination: ParkingAddress): void {
		const key = parkingKey(destination);
		if (this.lostParkings.has(key)) throw new ParkingLostError();

		const refusal = this.parkingRefusals.get(key);
		if (refusal) throw refusal.error;
	}

	readEntry(address: TopologyEntryAddress): StoredEntry {
		const bytes = this.entries.get(entryKey(address));
		if (bytes === undefined) return { kind: "absent" };

		return { kind: "present", bytes };
	}

	createEntry(address: TopologyEntryAddress, entry: Bytes): void {
		if (address.kind === "subscription")
			this.seedIndexMember(address.subscription);

		const key = entryKey(address);
		if (!this.entries.has(key)) this.entries.set(key, entry);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): boolean {
		if (this.replacementsToLose > 0) {
			this.replacementsToLose -= 1;
			return false;
		}

		const key = entryKey(address);
		const stored = this.entries.get(key);
		if (stored === undefined || !sameBytes(stored, current)) return false;

		this.entries.set(key, next);
		return true;
	}

	loseNextEntryReplacement(): void {
		this.replacementsToLose += 1;
	}

	inspectTopic(topic: Topic): BrokerResource {
		const settings = this.topics.get(topic.name);
		if (settings === undefined) return { kind: "absent" };

		return { kind: "present", settings };
	}

	createTopic(topic: Topic, retention: Retention = Retention.DEFAULT): void {
		this.lostTopics.delete(topic.name);
		if (this.topics.has(topic.name)) return;

		this.topics.set(topic.name, []);
		this.retentions.set(topic.name, retention);
	}

	reconcileTopic(topic: Topic, retention: Retention): void {
		this.retentions.set(topic.name, retention);
	}

	/** Whether storing `body` would take the topic past the limits it caps, as a server that discards new messages at its limits refuses them. */
	isFull(topic: Topic, body: Bytes): boolean {
		const retention = this.retentions.get(topic.name);
		const held = this.held.get(topic.name) ?? [];
		const bytes = held.reduce((total, entry) => total + entry.body.length, 0);
		const maxEntries = this.capsTopicEntries
			? retention?.maxEntries
			: undefined;

		return (
			held.length >= (maxEntries ?? Infinity) ||
			bytes + body.length > (retention?.maxBytes ?? Infinity)
		);
	}

	/** Removes what the topic holds from before the cutoff, and adds each removal a subscription owed to its gap totals. */
	sweep(topic: Topic, cutoffMs: number): readonly SweptGap[] {
		const held = this.held.get(topic.name) ?? [];
		const removed = new Set(
			held.filter((entry) => entry.storedAtMs < cutoffMs).map(({ id }) => id),
		);
		this.held.set(
			topic.name,
			held.filter((entry) => !removed.has(entry.id)),
		);

		const swept: SweptGap[] = [];
		for (const group of this.groups.values())
			if (group.sub.topic.equals(topic)) {
				const count = group.remove(removed);
				this.countGap(group.sub, count);
				swept.push(...sweptGaps(new SubscriptionAddress(group.sub), count));
			}
		return swept;
	}

	/** Removes the subscription's parked messages parked before the cutoff, adds them to its expired parked totals, and returns how many it removed. */
	expireParked(subscription: SubscriptionAddress, cutoffMs: number): number {
		const expired = this.parkedEntries(subscription, {
			limit: Number.POSITIVE_INFINITY,
		})
			.map(({ position }) => Number(position))
			.filter((index) => (this.parkedAt.get(index) ?? cutoffMs) < cutoffMs);
		for (const index of expired) this.expiredPositions.add(index);

		const current = this.gapsOf(subscription);
		this.gapTotals.set(subscriptionKey(subscription), {
			...current,
			parked: {
				...current.parked,
				expired: current.parked.expired + expired.length,
			},
		});
		return expired.length;
	}

	/** Adds one count of unknown size to the subscription's gap totals, or, for its parking, to its expired parked totals. */
	lost(subscription: SubscriptionAddress, resource: LostResource): void {
		const current = this.gapsOf(subscription);
		this.gapTotals.set(
			subscriptionKey(subscription),
			resource === "parking"
				? {
						...current,
						parked: { ...current.parked, unknown: current.parked.unknown + 1 },
					}
				: {
						...current,
						totals: { ...current.totals, unknown: current.totals.unknown + 1 },
					},
		);
	}

	gaps(topic: Topic): readonly SubscriptionGaps[] {
		return [...this.gapTotals.values()].filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}

	/** Each competing subscription's messages its group has not yet delivered, and what its parking holds. */
	backlog(topic: Topic): readonly SubscriptionBacklog[] {
		return [...this.groups.values()]
			.filter(
				({ sub }) =>
					sub.delivery === DeliveryMode.Competing && sub.topic.equals(topic),
			)
			.map((group) => ({
				subscription: new SubscriptionAddress(group.sub),
				lag: group.undelivered,
				parked: this.parkedEntries(group.sub, { limit: Infinity }).length,
			}));
	}

	private countGap(
		subscription: SubscriptionAddress,
		count: RemovedCount,
	): void {
		const { totals, parked } = this.gapsOf(subscription);
		this.gapTotals.set(subscriptionKey(subscription), {
			subscription: new SubscriptionAddress(subscription),
			parked,
			totals: {
				neverDelivered: {
					count: totals.neverDelivered.count + count.neverDelivered,
					bound: "exact",
				},
				removedWhilePending: {
					count: totals.removedWhilePending.count + count.removedWhilePending,
					bound: "exact",
				},
				unknown: totals.unknown,
			},
		});
	}

	private gapsOf(subscription: SubscriptionAddress): SubscriptionGaps {
		return (
			this.gapTotals.get(subscriptionKey(subscription)) ?? {
				subscription: new SubscriptionAddress(subscription),
				totals: {
					neverDelivered: { count: 0, bound: "exact" },
					removedWhilePending: { count: 0, bound: "exact" },
					unknown: 0,
				},
				parked: { expired: 0, unknown: 0 },
			}
		);
	}

	topicLength(topic: Topic): number {
		return this.held.get(topic.name)?.length ?? 0;
	}

	deleteTopic(topic: Topic): void {
		this.topics.delete(topic.name);
		this.retentions.delete(topic.name);
		this.held.delete(topic.name);
		this.lostTopics.add(topic.name);
		this.lose((sub) => sub.topic.equals(topic));
	}

	/** Whether a deduplicating publish stored `eventId` on `topic` less than the topic's recorded deduplication window before `nowMs`. */
	storedWithinWindow(topic: Topic, eventId: EventId, nowMs: number): boolean {
		const expiresAt = this.emitMarkers.get(emitKey(topic, eventId));
		return expiresAt !== undefined && nowMs < expiresAt;
	}

	/** Remembers `eventId` as stored on `topic` for the deduplication window its record entry holds. */
	markStored(topic: Topic, eventId: EventId, nowMs: number): void {
		const entry = this.readEntry({ kind: "topic", topic });
		if (entry.kind === "absent") return;

		const retention = TopologyEntry.decode(entry.bytes, "topic").retention;
		if (retention !== undefined)
			this.emitMarkers.set(
				emitKey(topic, eventId),
				nowMs + retention.deduplicationWindowMs,
			);
	}

	isLost(topic: Topic): boolean {
		return this.lostTopics.has(topic.name);
	}

	reconcilePosition(subscription: Subscription): void {
		this.groups.get(subscription.key())?.reconcileLease(subscription.leaseMs);

		const position = this.positions.get(subscription.key());
		if (position)
			this.seedPosition(
				position.subscription,
				position.settings.map((setting) => ({
					...setting,
					actual: setting.declared,
				})),
			);
	}

	inspectPosition(subscription: Subscription): PositionResource {
		const position = this.positions.get(subscription.key());
		const parkingLost = this.lostParkings.has(subscriptionKey(subscription));
		if (position === undefined)
			return {
				kind: "absent",
				lost: parkingLost ? ["messages", "parking"] : ["messages"],
			};
		if (parkingLost) return { kind: "absent", lost: ["parking"] };

		return { kind: "present", settings: position.settings };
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
		if (this.positionCreateError !== undefined) throw this.positionCreateError;
		if (this.isLost(subscription.topic)) throw new TopologyLostError();
		this.lostParkings.delete(subscriptionKey(subscription));
		if (this.positions.has(subscription.key())) return;

		this.seedPosition(subscription, []);
		if (subscription.delivery === DeliveryMode.Competing)
			this.offerRedriven(this.group(subscription.key(), subscription));
		if (start === "retained") this.offerHeld(subscription);
	}

	private offerRedriven(group: FakeGroup): void {
		const waiting = this.redriveRoutes.get(group.sub.key()) ?? [];
		this.redriveRoutes.delete(group.sub.key());
		for (const entry of waiting) group.offer(entry);
	}

	private offerHeld(subscription: Subscription): void {
		const group = this.group(subscription.key(), subscription);
		for (const entry of this.held.get(subscription.topic.name) ?? [])
			group.offer(entry);
	}

	deletePosition(subscription: SubscriptionAddress): void {
		this.lose((sub) => sub.key() === subscription.key());
	}

	failPositionDeletesWith(error: unknown): void {
		this.positionDeleteError = error;
	}

	seedIndexMember(subscription: SubscriptionAddress): void {
		const index = this.indexes.get(subscription.topic.name) ?? new Map();
		index.set(subscription.key(), subscription);
		this.indexes.set(subscription.topic.name, index);
	}

	listSubscriptions(topic: Topic): readonly SubscriptionAddress[] {
		return [...(this.indexes.get(topic.name)?.values() ?? [])];
	}

	failTopicDeletesWith(error: unknown): void {
		this.topicDeleteError = error;
	}

	deleteTopicByFlume(topic: Topic): void {
		if (this.topicDeleteError !== undefined) throw this.topicDeleteError;

		this.indexes.delete(topic.name);
		for (const [key, { subscription }] of this.gapTotals)
			if (subscription.topic.equals(topic)) this.gapTotals.delete(key);
		this.deleteTopic(topic);
	}

	deletePositionByFlume(subscription: SubscriptionAddress): void {
		if (this.positionDeleteError !== undefined) throw this.positionDeleteError;

		const key = subscriptionKey(subscription);
		this.parkedDeliveries.delete(key);
		this.parkingStarts.set(key, this.published.length);
		this.deletePosition(subscription);
	}

	private lose(affected: (sub: Subscription) => boolean): void {
		for (const [key, position] of this.positions)
			if (affected(position.subscription)) this.positions.delete(key);
		for (const [key, group] of this.groups)
			if (affected(group.sub)) this.removeGroup(key);
		for (const broker of this.brokers.values()) broker.lose(affected);
	}

	seedTopic(topic: Topic, settings: readonly BrokerSetting[]): void {
		this.topics.set(topic.name, settings);
	}

	seedPosition(
		subscription: Subscription,
		settings: readonly BrokerSetting[],
	): void {
		this.positions.set(subscription.key(), { subscription, settings });
	}

	topicEntry(topic: string): unknown {
		return this.decodedEntry(topicEntryKey(topic));
	}

	subscriptionEntry(names: SubscriptionNames): unknown {
		return this.decodedEntry(subscriptionEntryKey(names));
	}

	private decodedEntry(key: string): unknown {
		const bytes = this.entries.get(key);
		if (bytes === undefined) return undefined;

		return JSON.parse(new TextDecoder().decode(bytes));
	}

	group(key: string, sub: Subscription): FakeGroup {
		const existing = this.groups.get(key);
		if (existing) return existing;

		const group = new FakeGroup(sub, (entry) =>
			this.acknowledged(sub.topic, entry),
		);
		this.groups.set(key, group);
		return group;
	}

	private acknowledged(topic: Topic, entry: GroupEntry): void {
		if (entry.route !== "topic") return;
		if (this.retentions.get(topic.name)?.strategy !== "untilAcknowledged")
			return;
		for (const group of this.groups.values())
			if (group.sub.topic.equals(topic) && group.owes(entry.id)) return;

		const held = this.held.get(topic.name) ?? [];
		this.held.set(
			topic.name,
			held.filter((kept) => kept.id !== entry.id),
		);
	}

	destroyGroup(key: string): void {
		this.groups.delete(key);
	}

	/** Each instance's broadcast position of the topic, idle for as long as its group shows no read or extension. */
	instancePositions(topic: Topic, nowMs: number): ObservedPosition[] {
		const positions: ObservedPosition[] = [];
		for (const [key, group] of this.groups) {
			const { sub } = group;
			if (sub.delivery !== DeliveryMode.Broadcast || !sub.topic.equals(topic))
				continue;

			const instanceId = [...this.brokers.keys()].find(
				(id) =>
					instancePositionKey({ subscription: sub, instanceId: id }) === key,
			);
			if (instanceId === undefined) continue;

			positions.push({
				subscription: sub,
				instanceId,
				activity: { kind: "idle", idleMs: group.idleMs(nowMs) },
			});
		}
		return positions;
	}

	/** How many of the subscription's deliveries the server holds pending, or of the given instance's for a broadcast one. */
	pendingDeliveries(
		subscription: SubscriptionAddress,
		instanceId?: string,
	): number {
		const key =
			instanceId === undefined
				? subscription.key()
				: instancePositionKey({ subscription, instanceId });
		return this.groups.get(key)?.pending ?? 0;
	}

	/** Deletes one instance's broadcast position, and ends the consumer reading it as lost. */
	deleteInstancePosition(position: InstancePosition): void {
		this.removeGroup(instancePositionKey(position));
		this.brokers
			.get(position.instanceId)
			?.lose((sub) => sub.key() === position.subscription.key());
	}

	/** Whether the instance's broadcast position was ever removed, by flume or by another instance that found it dead, though the instance may have created it again since. */
	instancePositionRemoved(position: InstancePosition): boolean {
		return this.removedGroups.has(instancePositionKey(position));
	}

	private removeGroup(key: string): void {
		this.groups.delete(key);
		this.removedGroups.add(key);
	}

	/** Moves the page's parked entries that `rules` choose to the subscription's group as new entries, or keeps them on its redrive route until a group exists. */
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
		const entries = this.parkedEntries(subscription, page);
		const skipped: ParkedEntry[] = [];
		let moved = 0;

		for (const entry of entries) {
			const choice = rules.choose(entry);
			if (choice.kind === "skip") {
				skipped.push(entry);
				continue;
			}

			this.redrivenPositions.add(Number(entry.position));
			this.sequence += 1;
			this.routeRedriven(subscription, {
				id: `${this.sequence}`,
				body: choice.envelope,
				storedAtMs,
				route: "redrive",
			});
			moved += 1;
		}

		return { moved, skipped, last: entries.at(-1)?.position };
	}

	private routeRedriven(
		subscription: SubscriptionAddress,
		entry: GroupEntry,
	): void {
		const group = this.groups.get(subscription.key());
		if (group) {
			group.offer(entry);
			return;
		}

		const route = this.redriveRoutes.get(subscription.key()) ?? [];
		this.redriveRoutes.set(subscription.key(), [...route, entry]);
	}

	/** Lists the subscription's parking records, each at its index among everything published. */
	parkedEntries(
		subscription: SubscriptionAddress,
		page: ParkingPage,
	): ParkedEntry[] {
		const after = page.after === undefined ? -1 : publishedIndex(page.after);
		const start = this.parkingStarts.get(subscriptionKey(subscription)) ?? 0;
		const entries: ParkedEntry[] = [];
		for (const [index, { destination, body }] of this.published.entries()) {
			if (index <= after || index < start) continue;
			if (this.redrivenPositions.has(index)) continue;
			if (this.expiredPositions.has(index)) continue;
			if (!parksFor(destination, subscription)) continue;

			entries.push({ kind: "frame", position: String(index), frame: body });
			if (entries.length === page.limit) break;
		}

		return entries;
	}

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): PublishedMessage[] {
		const key = (
			typeof destination === "string" ? new Topic(destination) : destination
		).key();
		return this.published.filter((m) => m.destination.key() === key);
	}
}

function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntryKey(address.topic.name);

	const { subscription } = address;
	return subscriptionEntryKey({
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		name: subscription.name,
	});
}

function topicEntryKey(topic: string): string {
	return JSON.stringify(["topic", topic]);
}

function subscriptionEntryKey({
	topic,
	namespace,
	name,
}: SubscriptionNames): string {
	return JSON.stringify(["subscription", topic, namespace, name]);
}

function sameBytes(a: Bytes, b: Bytes): boolean {
	return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function publishedIndex(position: string): number {
	const index = Number(position);
	if (!/^(0|[1-9][0-9]*)$/.test(position) || !Number.isSafeInteger(index))
		throw unlistedPosition();

	return index;
}

function parksFor(
	destination: Topic | ParkingAddress,
	subscription: SubscriptionAddress,
): boolean {
	return (
		destination instanceof ParkingAddress &&
		destination.topic.equals(subscription.topic) &&
		destination.namespace === subscription.namespace &&
		destination.subscription === subscription.name
	);
}

function parkingKey(destination: ParkingAddress): string {
	return subscriptionKey({
		topic: destination.topic,
		namespace: destination.namespace,
		name: destination.subscription,
	});
}

function sweptGaps(
	subscription: SubscriptionAddress,
	{ neverDelivered, removedWhilePending }: RemovedCount,
): SweptGap[] {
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

function emitKey(topic: Topic, eventId: EventId): string {
	return JSON.stringify([topic.name, eventId.producer, eventId.value]);
}
