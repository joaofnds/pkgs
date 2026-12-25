import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { InstancePosition, ObservedPosition } from "../ports/retention-sweep";
import {
	BrokerResource,
	BrokerSetting,
	PresentPosition,
} from "../ports/topology-store";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeGroup, GroupEntry } from "./fake-group";

interface Position {
	readonly group: FakeGroup;
	readonly settings: readonly BrokerSetting[];
}

interface HolderAddress {
	readonly subscription: SubscriptionAddress;
	readonly instanceId?: string;
}

export interface PositionAddress extends HolderAddress {
	readonly subscription: Subscription;
}

export class FakePositions {
	private readonly positions = new Map<string, Position>();
	private readonly removed = new Set<string>();
	private readonly redriven = new Map<string, readonly GroupEntry[]>();

	constructor(
		private readonly acknowledged: (topic: Topic, entry: GroupEntry) => void,
	) {}

	inspect(address: PositionAddress): BrokerResource {
		const position = this.positions.get(positionKey(address));
		if (position === undefined) return { kind: "absent" };

		return { kind: "present", settings: position.settings };
	}

	seed(address: PositionAddress, settings: readonly BrokerSetting[]): void {
		this.positions.set(positionKey(address), {
			group: this.maybeGroupOf(address) ?? this.opened(address),
			settings,
		});
	}

	create(
		address: PositionAddress,
		owed: readonly GroupEntry[],
	): PresentPosition {
		const group = this.opened(address);
		const waiting = this.waitingRedriven(address.subscription);

		for (const entry of [...waiting, ...owed]) group.offer(entry);

		return { kind: "present", settings: [] };
	}

	reconcile(address: PositionAddress): void {
		const position = this.positions.get(positionKey(address));
		if (position === undefined) return;

		this.seed(
			address,
			position.settings.map((setting) => ({
				...setting,
				actual: setting.declared,
			})),
		);
	}

	delete(affected: (sub: Subscription) => boolean): void {
		for (const [key, position] of this.positions) {
			if (affected(position.group.sub)) this.remove(key);
		}
	}

	forgetRedriven(subscription: SubscriptionAddress): void {
		this.redriven.delete(subscription.key());
	}

	routeRedriven(subscription: SubscriptionAddress, entry: GroupEntry): void {
		const key = subscription.key();
		const position = this.positions.get(key);
		if (position === undefined) {
			this.redriven.set(key, [...this.redrivenUnder(key), entry]);
		} else {
			position.group.offer(entry);
		}
	}

	maybeGroupOf(address: PositionAddress): FakeGroup | undefined {
		return this.positions.get(positionKey(address))?.group;
	}

	groupsOf(topic: Topic): readonly FakeGroup[] {
		return Array.from(this.positions.values())
			.map(({ group }) => group)
			.filter(({ sub }) => sub.topic.equals(topic));
	}

	observed(topic: Topic, nowMs: number): readonly ObservedPosition[] {
		return this.groupsOf(topic).flatMap((group) =>
			group.instanceId === undefined
				? []
				: {
						subscription: group.sub.address,
						instanceId: group.instanceId,
						activity: { kind: "idle", idleMs: group.idleMs(nowMs) },
					},
		);
	}

	pending(address: HolderAddress): number {
		const position = this.positions.get(holderKey(address));
		if (position === undefined) {
			throw new FakeBrokerMisuseError(
				"unknown-position",
				address.subscription.key(),
			);
		}

		return position.group.pending;
	}

	leave(position: InstancePosition): void {
		this.positions.delete(instanceKey(position));
	}

	deleteInstance(position: InstancePosition): void {
		this.remove(instanceKey(position));
	}

	wasRemoved(position: InstancePosition): boolean {
		return this.removed.has(instanceKey(position));
	}

	private opened(address: PositionAddress): FakeGroup {
		const { subscription, instanceId } = address;
		const group = new FakeGroup({
			sub: subscription,
			instanceId: isBroadcast(subscription) ? instanceId : undefined,
			acknowledged: (entry) => this.acknowledged(subscription.topic, entry),
		});

		this.positions.set(positionKey(address), { group, settings: [] });

		return group;
	}

	private waitingRedriven(
		subscription: SubscriptionAddress,
	): readonly GroupEntry[] {
		const key = subscription.key();
		const waiting = this.redrivenUnder(key);

		this.redriven.delete(key);

		return waiting;
	}

	private redrivenUnder(key: string): readonly GroupEntry[] {
		const redriven = this.redriven.get(key);
		if (redriven === undefined) return [];

		return redriven;
	}

	private remove(key: string): void {
		this.positions.delete(key);
		this.removed.add(key);
	}
}

function isBroadcast(subscription: Subscription): boolean {
	return subscription.delivery === DeliveryMode.Broadcast;
}

function positionKey({ subscription, instanceId }: PositionAddress): string {
	return isBroadcast(subscription)
		? holderKey({ subscription, instanceId })
		: subscription.key();
}

function holderKey({ subscription, instanceId }: HolderAddress): string {
	return instanceId === undefined
		? subscription.key()
		: instanceKey({ subscription, instanceId });
}

function instanceKey({ subscription, instanceId }: InstancePosition): string {
	return JSON.stringify([subscription.key(), instanceId]);
}
