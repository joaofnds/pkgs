import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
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
}

export class FakeGroup {
	private readonly members: GroupMember[] = [];
	private readonly ready: ReadyDelivery[] = [];
	private readonly held = new Map<FakeDeliveredMessage, HeldDelivery>();

	constructor(
		readonly sub: Subscription,
		private readonly leaseMs: number,
	) {}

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
		while (this.members.length > 0) {
			const next = this.ready.shift();
			if (next === undefined) return;

			this.dispatch(this.idlest(), next);
		}
	}

	private idlest(): GroupMember {
		return this.members.reduce((idlest, member) =>
			member.inFlight < idlest.inFlight ? member : idlest,
		);
	}

	private dispatch(member: GroupMember, delivery: ReadyDelivery): void {
		const msg = member.message(delivery, {
			isCurrent: () => this.held.has(msg),
			settle: (outcome) => {
				this.held.delete(msg);
				member.inFlight -= 1;
				if (outcome === "nacked") this.retry(delivery);

				this.dispatchReady();
			},
		});

		member.inFlight += 1;
		this.held.set(msg, { ...delivery, member });
		member.deliver(msg).catch(() => this.abandon(msg));
	}

	private abandon(msg: FakeDeliveredMessage): void {
		const delivery = this.held.get(msg);
		if (delivery === undefined) return;

		this.held.delete(msg);
		delivery.member.inFlight -= 1;
		delivery.member.clock.after(this.leaseMs, () => {
			this.retry(delivery);
			this.dispatchReady();
		});
	}

	private release(msg: FakeDeliveredMessage, delivery: HeldDelivery): void {
		this.held.delete(msg);
		delivery.member.inFlight -= 1;
		this.retry(delivery);
	}

	private retry(delivery: ReadyDelivery): void {
		this.ready.push({
			entry: delivery.entry,
			deliveryCount: delivery.deliveryCount + 1,
		});
	}
}
