import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import {
	ConsumerTerms,
	DeliveredMessage,
	DeliveryRoute,
} from "../ports/consumer";
import {
	DeliverySession,
	FakeDeliveredMessage,
} from "./fake-delivered-message";

export interface MemberConnection {
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly message: (
		delivery: ReadyDelivery,
		session: DeliverySession,
	) => FakeDeliveredMessage;
	readonly clock: Clock;
	readonly terms: ConsumerTerms;
	readonly connected: boolean;
}

export interface GroupMember extends MemberConnection {
	connected: boolean;
	stopping: boolean;
	stopped: boolean;
}

export interface GroupEntry {
	readonly id: string;
	readonly body: Bytes;
	readonly storedAtServerMs: number;
	readonly route: DeliveryRoute;
}

export interface ReadyDelivery {
	readonly entry: GroupEntry;
	readonly deliveryCount: number;
}

export interface FakeGroupOptions {
	readonly sub: Subscription;
	readonly instanceId?: string;
	readonly acknowledged: (entry: GroupEntry) => void;
}

export interface RemovedCount {
	readonly neverDelivered: number;
	readonly removedWhilePending: number;
}

interface HeldDelivery extends ReadyDelivery {
	readonly member: GroupMember;
	cancelLease: CancelTimer;
}

export class FakeGroup {
	private readonly members: GroupMember[] = [];
	private readonly ready: ReadyDelivery[] = [];
	private readonly held = new Map<FakeDeliveredMessage, HeldDelivery>();
	private readonly owed = new Set<string>();
	private readonly acknowledged: (entry: GroupEntry) => void;
	readonly sub: Subscription;
	readonly instanceId?: string;
	private activeAtMs?: number;

	constructor({ sub, instanceId, acknowledged }: FakeGroupOptions) {
		this.sub = sub;
		this.instanceId = instanceId;
		this.acknowledged = acknowledged;
	}

	idleMs(nowMs: number): number {
		const reading = this.members.some((member) => this.canTake(member));
		if (reading || this.activeAtMs === undefined) return 0;

		return nowMs - this.activeAtMs;
	}

	get undelivered(): number {
		return this.ready.filter(({ deliveryCount }) => deliveryCount === 1).length;
	}

	get pending(): number {
		return this.owed.size - this.undelivered;
	}

	owes(entryId: string): boolean {
		return this.owed.has(entryId);
	}

	remove(entryIds: ReadonlySet<string>): RemovedCount {
		let neverDelivered = 0;
		let removedWhilePending = 0;

		for (const id of entryIds) {
			if (!this.owed.has(id)) continue;

			if (this.unread(id)) neverDelivered += 1;
			else removedWhilePending += 1;

			this.owed.delete(id);
		}

		const kept = this.ready.filter(({ entry }) => !entryIds.has(entry.id));

		this.ready.splice(0, this.ready.length, ...kept);

		return { neverDelivered, removedWhilePending };
	}

	private unread(entryId: string): boolean {
		return this.ready.some(
			({ entry, deliveryCount }) => entry.id === entryId && deliveryCount === 1,
		);
	}

	join(connection: MemberConnection): GroupMember {
		const member: GroupMember = {
			...connection,
			stopping: false,
			stopped: false,
		};

		this.activeAtMs = member.clock.monotonicNow();
		this.members.push(member);
		this.dispatchOnceFreed(member);
		this.dispatchReady();

		return member;
	}

	disconnect(member: GroupMember): void {
		if (this.canTake(member)) this.activeAtMs = member.clock.monotonicNow();

		member.connected = false;
	}

	reconnect(member: GroupMember): void {
		member.connected = true;
		this.dispatchReady();
	}

	quiesce(member: GroupMember): void {
		member.stopping = true;

		const at = this.members.indexOf(member);
		if (at >= 0) this.members.splice(at, 1);
	}

	leave(member: GroupMember): void {
		member.stopped = true;
		this.quiesce(member);
	}

	owe(entryId: string): void {
		this.owed.add(entryId);
	}

	offer(entry: GroupEntry): void {
		this.owed.add(entry.id);
		this.ready.push({ entry, deliveryCount: 1 });
		this.dispatchReady();
	}

	private dispatchReady(): void {
		while (this.ready.length > 0) {
			const member = this.freest();
			if (!member) return;

			const next = this.ready.shift();
			if (next) this.dispatch(member, next);
		}
	}

	private freest(): GroupMember | undefined {
		const free = this.members.filter((member) => this.canTake(member));
		if (free.length === 0) return undefined;

		return free.reduce((freest, member) =>
			member.terms.slots.free > freest.terms.slots.free ? member : freest,
		);
	}

	private canTake(member: GroupMember): boolean {
		return member.connected && member.terms.slots.free > 0;
	}

	private dispatch(member: GroupMember, delivery: ReadyDelivery): void {
		const lease = () =>
			member.clock.after(member.terms.leaseMs, () => this.expire(msg, held));
		const held: HeldDelivery = { ...delivery, member, cancelLease: lease() };
		const msg = member.message(delivery, {
			isCurrent: () => this.held.has(msg),
			settle: () => {
				this.release(msg, held);
				this.withdraw(held.entry);
				this.owed.delete(held.entry.id);
				this.acknowledged(held.entry);
				this.dispatchReady();
			},
			handBack: (delayMs) => {
				this.release(msg, held);
				this.retryAfter(held, delayMs);
				this.dispatchReady();
			},
			extend: () => {
				if (!this.held.has(msg)) return;

				held.cancelLease();
				held.cancelLease = lease();
				this.activeAtMs = member.clock.monotonicNow();
			},
		});

		this.activeAtMs = member.clock.monotonicNow();
		this.held.set(msg, held);

		void member.deliver(msg).catch(() => {});
		this.dispatchOnceFreed(member);
	}

	private dispatchOnceFreed({ terms: { slots } }: GroupMember): void {
		if (slots.free === 0) void slots.freed().then(() => this.dispatchReady());
	}

	private withdraw(entry: GroupEntry): void {
		for (const [msg, held] of this.held)
			if (held.entry.id === entry.id) this.release(msg, held);

		const waiting = this.ready.findIndex(
			(ready) => ready.entry.id === entry.id,
		);
		if (waiting >= 0) this.ready.splice(waiting, 1);
	}

	private expire(msg: FakeDeliveredMessage, held: HeldDelivery): void {
		this.held.delete(msg);
		this.retry(held);
		this.dispatchReady();
	}

	private release(msg: FakeDeliveredMessage, held: HeldDelivery): void {
		this.held.delete(msg);
		held.cancelLease();
	}

	private retryAfter(held: HeldDelivery, delayMs: number): void {
		if (delayMs === 0) {
			this.retry(held);
			return;
		}

		held.member.clock.after(delayMs, () => {
			this.retry(held);
			this.dispatchReady();
		});
	}

	private retry(delivery: ReadyDelivery): void {
		if (!this.owed.has(delivery.entry.id)) return;

		this.ready.push({
			entry: delivery.entry,
			deliveryCount: delivery.deliveryCount + 1,
		});
	}
}
