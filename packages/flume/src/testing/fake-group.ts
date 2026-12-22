import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import { DeliveredMessage, DeliveryRoute } from "../ports/consumer";
import {
	DeliverySession,
	FakeDeliveredMessage,
} from "./fake-delivered-message";

export interface MemberConnection {
	readonly deliver: (
		msg: DeliveredMessage,
		finished: () => void,
	) => Promise<void>;
	readonly message: (
		delivery: ReadyDelivery,
		session: DeliverySession,
	) => FakeDeliveredMessage;
	readonly clock: Clock;
	readonly slots: number;
	readonly connected: boolean;
}

export interface GroupMember extends MemberConnection {
	connected: boolean;
	inFlight: number;
	stopping: boolean;
	stopped: boolean;
}

export interface GroupEntry {
	readonly id: string;
	readonly body: Bytes;
	readonly storedAtMs: number;
	readonly route: DeliveryRoute;
}

export interface ReadyDelivery {
	readonly entry: GroupEntry;
	readonly deliveryCount: number;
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
	private readonly removed = new Set<string>();
	private activeAtMs: number | undefined;

	constructor(
		readonly sub: Subscription,
		private readonly acknowledged: (entry: GroupEntry) => void = () => {},
	) {}

	/** How long no member read the group or extended a delivery, where a connected member with a free slot reads all the time. */
	idleMs(nowMs: number): number {
		const reading = this.members.some((member) => this.reads(member));
		if (reading || this.activeAtMs === undefined) return 0;

		return nowMs - this.activeAtMs;
	}

	/** How many entries the group holds that no member has received yet. */
	get undelivered(): number {
		return this.ready.filter(({ deliveryCount }) => deliveryCount === 1).length;
	}

	/** Whether the group has yet to acknowledge the entry it was offered. */
	owes(entryId: string): boolean {
		return this.owed.has(entryId);
	}

	/** Drops the entries the topic no longer holds, and counts each the group owed by whether it had received it. A delivery in progress still settles, and is not redelivered. */
	remove(entryIds: ReadonlySet<string>): RemovedCount {
		let neverDelivered = 0;
		let removedWhilePending = 0;
		for (const id of entryIds) {
			if (!this.owed.has(id)) continue;

			this.removed.add(id);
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
			inFlight: 0,
			stopping: false,
			stopped: false,
		};

		this.activeAtMs = member.clock.monotonicNow();
		this.members.push(member);
		this.dispatchReady();
		return member;
	}

	/** Hands the member nothing until it reconnects, and leaves what it holds with it. */
	disconnect(member: GroupMember): void {
		if (this.reads(member)) this.activeAtMs = member.clock.monotonicNow();

		member.connected = false;
	}

	reconnect(member: GroupMember): void {
		member.connected = true;
		this.dispatchReady();
	}

	/** Hands the member nothing more, and leaves what it holds with it until it leaves. */
	quiesce(member: GroupMember): void {
		member.stopping = true;
		const at = this.members.indexOf(member);
		if (at >= 0) this.members.splice(at, 1);
	}

	leave(member: GroupMember): void {
		if (member.stopped) return;

		member.stopped = true;
		this.quiesce(member);
		for (const [msg, delivery] of this.held)
			if (delivery.member === member && this.release(msg, delivery))
				this.retry(delivery);

		this.dispatchReady();
	}

	/** Removes a member that ended without handing back what it holds, so its deliveries return only as their leases end. */
	abandon(member: GroupMember): void {
		if (member.stopped) return;

		member.stopped = true;
		this.quiesce(member);
	}

	/** Owes the entry before it is offered, so a group that settles it first leaves it to the groups still owing it. */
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
			const member = this.idlest();
			if (!member) return;

			const next = this.ready.shift();
			if (next) this.dispatch(member, next);
		}
	}

	private idlest(): GroupMember | undefined {
		const free = this.members.filter((member) => this.reads(member));
		if (free.length === 0) return undefined;

		return free.reduce((idlest, member) =>
			member.inFlight < idlest.inFlight ? member : idlest,
		);
	}

	private reads(member: GroupMember): boolean {
		return member.connected && member.inFlight < member.slots;
	}

	private dispatch(member: GroupMember, delivery: ReadyDelivery): void {
		const lease = () =>
			member.clock.after(this.sub.leaseMs, () => this.expire(msg, held));
		const held: HeldDelivery = { ...delivery, member, cancelLease: lease() };
		const msg = member.message(delivery, {
			isCurrent: () => this.held.has(msg),
			settle: () => {
				this.release(msg, held);
				this.owed.delete(held.entry.id);
				this.acknowledged(held.entry);
				this.dispatchReady();
			},
			handBack: (delayMs) => {
				if (this.release(msg, held)) this.retryAfter(held, delayMs);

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
		member.inFlight += 1;
		this.held.set(msg, held);
		void member
			.deliver(msg, () => {
				member.inFlight -= 1;
				this.dispatchReady();
			})
			.catch(() => {});
	}

	private acknowledgeElsewhere(entry: GroupEntry): void {
		for (const [msg, held] of this.held)
			if (held.entry.id === entry.id) {
				this.held.delete(msg);
				held.cancelLease();
			}

		const waiting = this.ready.findIndex(
			(ready) => ready.entry.id === entry.id,
		);
		if (waiting >= 0) this.ready.splice(waiting, 1);
	}

	private expire(msg: FakeDeliveredMessage, held: HeldDelivery): void {
		if (this.held.has(msg)) this.held.delete(msg);

		this.retry(held);
		this.dispatchReady();
	}

	private release(msg: FakeDeliveredMessage, held: HeldDelivery): boolean {
		if (!this.held.has(msg)) {
			this.acknowledgeElsewhere(held.entry);
			return false;
		}

		this.held.delete(msg);
		held.cancelLease();
		return true;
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
		if (this.removed.has(delivery.entry.id)) return;

		this.ready.push({
			entry: delivery.entry,
			deliveryCount: delivery.deliveryCount + 1,
		});
	}
}
