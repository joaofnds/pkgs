import { DeliveryLease } from "./delivery-lease";
import { Lease } from "./nats-delivered-message";

/** The lease of a delivery no other instance can take over, so its holder is never fenced. */
export class UnfencedLease implements Lease {
	constructor(private readonly lease: DeliveryLease) {}

	fenced(): boolean {
		return false;
	}

	renew(extend: () => Promise<void>): Promise<void> {
		return this.lease.renew(extend);
	}

	acknowledge(send: () => Promise<void>, signal: AbortSignal): Promise<void> {
		return this.lease.acknowledge(send, signal);
	}

	handBack(send: () => Promise<void>): Promise<void> {
		return this.lease.handBack(send);
	}
}
