import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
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
}

export interface GroupMember extends MemberConnection {
	inFlight: number;
	stopped: boolean;
}

export interface GroupEntry {
	readonly id: string;
	readonly body: Bytes;
}

export interface ReadyDelivery {
	readonly entry: GroupEntry;
	readonly deliveryCount: number;
}

interface HeldDelivery extends ReadyDelivery {
	readonly member: GroupMember;
	cancelLease: CancelTimer;
}

export class FakeGroup {
	private readonly members: GroupMember[] = [];
	private readonly ready: ReadyDelivery[] = [];
	private readonly held = new Map<FakeDeliveredMessage, HeldDelivery>();

	constructor(readonly sub: Subscription) {}

	join(connection: MemberConnection): GroupMember {
		const member: GroupMember = { ...connection, inFlight: 0, stopped: false };

		this.members.push(member);
		this.dispatchReady();
		return member;
	}

	leave(member: GroupMember): void {
		if (member.stopped) return;

		member.stopped = true;
		this.members.splice(this.members.indexOf(member), 1);
		for (const [msg, delivery] of this.held)
			if (delivery.member === member) this.release(msg, delivery);

		this.dispatchReady();
	}

	offer(entry: GroupEntry): void {
		this.ready.push({ entry, deliveryCount: 1 });
		this.dispatchReady();
	}

	private dispatchReady(): void {
		for (
			let member = this.idlest();
			member && this.ready.length > 0;
			member = this.idlest()
		) {
			const next = this.ready.shift();
			if (next) this.dispatch(member, next);
		}
	}

	private idlest(): GroupMember | undefined {
		const free = this.members.filter(
			(member) => member.inFlight < member.slots,
		);
		if (free.length === 0) return undefined;

		return free.reduce((idlest, member) =>
			member.inFlight < idlest.inFlight ? member : idlest,
		);
	}

	private dispatch(member: GroupMember, delivery: ReadyDelivery): void {
		const lease = () =>
			member.clock.after(this.sub.leaseMs, () => this.expire(msg, held));
		const held: HeldDelivery = { ...delivery, member, cancelLease: lease() };
		const msg = member.message(delivery, {
			isCurrent: () => this.held.has(msg),
			settle: (outcome) => {
				if (!this.held.has(msg)) {
					this.acknowledgeElsewhere(delivery.entry);
					return;
				}

				this.held.delete(msg);
				held.cancelLease();
				if (outcome === "nacked") this.retry(held);

				this.dispatchReady();
			},
			extend: () => {
				if (!this.held.has(msg)) return;

				held.cancelLease();
				held.cancelLease = lease();
			},
		});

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

	private release(msg: FakeDeliveredMessage, held: HeldDelivery): void {
		this.held.delete(msg);
		held.cancelLease();
		this.retry(held);
	}

	private retry(delivery: ReadyDelivery): void {
		this.ready.push({
			entry: delivery.entry,
			deliveryCount: delivery.deliveryCount + 1,
		});
	}
}
