import { Lease } from "./nats-delivered-message";

export class UnfencedLease implements Lease {
	constructor(private readonly lease: Lease) {}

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
