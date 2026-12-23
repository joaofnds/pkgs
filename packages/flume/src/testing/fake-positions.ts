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

	delete(affected: (sub: Subscription) => boolean): void {
		for (const [key, position] of this.positions)
			if (affected(position.subscription)) this.positions.delete(key);
		for (const [key, group] of this.groups)
			if (affected(group.sub)) this.removeGroup(key);
	}

	routeRedriven(subscription: SubscriptionAddress, entry: GroupEntry): void {
		const key = subscription.key();
		const group = this.groups.get(key);
		if (group) {
			group.offer(entry);

			return;
		}

		this.redriven.set(key, [...(this.redriven.get(key) ?? []), entry]);
	}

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
