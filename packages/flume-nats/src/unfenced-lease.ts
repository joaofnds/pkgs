import { Lease } from "./nats-delivered-message";

/** The lease of a delivery no other instance can take over, so its holder is never fenced. */
export class UnfencedLease implements Lease {
	constructor(private readonly flush: () => Promise<void>) {}

	fenced(): boolean {
		return false;
	}

	async renew(send: () => void): Promise<void> {
		send();
		await this.flush();
	}
}
