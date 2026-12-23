import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { InstancePosition, ObservedPosition } from "../ports/retention-sweep";
import { BrokerResource, BrokerSetting } from "../ports/topology-store";
import { FakeGroup, GroupEntry } from "./fake-group";

interface Position {
	readonly subscription: Subscription;
	readonly settings: readonly BrokerSetting[];
}

/** The positions a fake server holds, and the group each one's members read through. */
export class FakePositions {
	private readonly positions = new Map<string, Position>();
	private readonly groups = new Map<string, FakeGroup>();
	private readonly removedGroups = new Set<string>();
	private readonly redriven = new Map<string, readonly GroupEntry[]>();

	constructor(
		private readonly acknowledged: (topic: Topic, entry: GroupEntry) => void,
	) {}

	inspect(subscription: Subscription): BrokerResource {
		const position = this.positions.get(subscription.key());
		if (position === undefined) return { kind: "absent" };

		return { kind: "present", settings: position.settings };
	}

	has(subscription: Subscription): boolean {
		return this.positions.has(subscription.key());
	}

	seed(subscription: Subscription, settings: readonly BrokerSetting[]): void {
		this.positions.set(subscription.key(), { subscription, settings });
	}

	create(subscription: Subscription): void {
		this.seed(subscription, []);
		if (subscription.delivery !== DeliveryMode.Competing) return;

		const key = subscription.key();
		const group = this.groupAt(key, subscription);
		const waiting = this.redriven.get(key) ?? [];

		this.redriven.delete(key);
		for (const entry of waiting) group.offer(entry);
	}

	offer(subscription: Subscription, entries: readonly GroupEntry[]): void {
		const group = this.groupAt(subscription.key(), subscription);

		for (const entry of entries) group.offer(entry);
	}

	reconcile(subscription: Subscription): void {
		const key = subscription.key();
		const position = this.positions.get(key);

		this.groups.get(key)?.reconcileLease(subscription.leaseMs);
		if (position)
			this.seed(
				position.subscription,
				position.settings.map((setting) => ({
					...setting,
					actual: setting.declared,
				})),
			);
	}

	/** Deletes each position `affected` selects, and its groups. */
	delete(affected: (sub: Subscription) => boolean): void {
		for (const [key, position] of this.positions)
			if (affected(position.subscription)) this.positions.delete(key);
		for (const [key, group] of this.groups)
			if (affected(group.sub)) this.removeGroup(key);
	}

	/** Gives the entry to the subscription's group, or keeps it on the redrive route until a group exists. */
	routeRedriven(subscription: SubscriptionAddress, entry: GroupEntry): void {
		const key = subscription.key();
		const group = this.groups.get(key);
		if (group) {
			group.offer(entry);

			return;
		}

		this.redriven.set(key, [...(this.redriven.get(key) ?? []), entry]);
	}

	/** The group the instance reads the subscription through: its own for a broadcast, and the one every instance shares otherwise. */
	group(sub: Subscription, instanceId: string): FakeGroup {
		if (sub.delivery !== DeliveryMode.Broadcast)
			return this.groupAt(sub.key(), sub);

		return this.groupAt(
			instanceKey({ subscription: sub, instanceId }),
			sub,
			instanceId,
		);
	}

	groupsOf(topic: Topic): readonly FakeGroup[] {
		return [...this.groups.values()].filter((group) =>
			group.sub.topic.equals(topic),
		);
	}

	/** Each instance's broadcast position of the topic, idle for as long as its group shows no read or extension. */
	observed(topic: Topic, nowMs: number): readonly ObservedPosition[] {
		return this.groupsOf(topic).flatMap((group) =>
			group.instanceId === undefined
				? []
				: {
						subscription: group.sub,
						instanceId: group.instanceId,
						activity: { kind: "idle", idleMs: group.idleMs(nowMs) },
					},
		);
	}

	pending(subscription: SubscriptionAddress, instanceId?: string): number {
		const key =
			instanceId === undefined
				? subscription.key()
				: instanceKey({ subscription, instanceId });

		return this.groups.get(key)?.pending ?? 0;
	}

	/** Forgets the instance's position when its own consumer stops, which leaves no trace of a removal. */
	leave(position: InstancePosition): void {
		this.groups.delete(instanceKey(position));
	}

	deleteInstance(position: InstancePosition): void {
		this.removeGroup(instanceKey(position));
	}

	wasRemoved(position: InstancePosition): boolean {
		return this.removedGroups.has(instanceKey(position));
	}

	private groupAt(
		key: string,
		sub: Subscription,
		instanceId?: string,
	): FakeGroup {
		const existing = this.groups.get(key);
		if (existing) return existing;

		const group = new FakeGroup({
			sub,
			instanceId,
			acknowledged: (entry) => this.acknowledged(sub.topic, entry),
		});

		this.groups.set(key, group);

		return group;
	}

	private removeGroup(key: string): void {
		this.groups.delete(key);
		this.removedGroups.add(key);
	}
}

function instanceKey({ subscription, instanceId }: InstancePosition): string {
	return JSON.stringify([subscription.key(), instanceId]);
}
