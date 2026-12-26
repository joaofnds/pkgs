import { observeFailure, observeSafely } from "@joaofnds/flume/adapter";

import { BrokerProbe } from "./broker-probe";

export class GuardedBrokerProbe implements BrokerProbe {
	constructor(private readonly delegate: BrokerProbe) {}

	connected(): void {
		observeSafely(() => this.delegate.connected());
	}

	disconnected(cause: unknown): void {
		observeSafely(() => this.delegate.disconnected(observeFailure(cause)));
	}

	reconnected(): void {
		observeSafely(() => this.delegate.reconnected());
	}

	dialFailed(cause: unknown): void {
		observeSafely(() => this.delegate.dialFailed(observeFailure(cause)));
	}

	authenticatorFailed(cause: unknown): void {
		observeSafely(() =>
			this.delegate.authenticatorFailed(observeFailure(cause)),
		);
	}

	statusWatchFailed(cause: unknown): void {
		observeSafely(() => this.delegate.statusWatchFailed(observeFailure(cause)));
	}

	abandonedConnectionFailed(cause: unknown): void {
		observeSafely(() =>
			this.delegate.abandonedConnectionFailed(observeFailure(cause)),
		);
	}
}
