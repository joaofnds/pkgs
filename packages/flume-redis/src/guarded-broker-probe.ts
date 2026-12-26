import { observeFailure, observeSafely } from "@joaofnds/flume/adapter";

import { BrokerProbe, RedisUnreachableConfirmation } from "./broker-probe";

export class GuardedBrokerProbe implements BrokerProbe<unknown> {
	constructor(private readonly delegate: BrokerProbe) {}

	nodeSizeUnknown(cause: unknown): void {
		observeSafely(() => this.delegate.nodeSizeUnknown(observeFailure(cause)));
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void {
		observeSafely(() =>
			this.delegate.confirmUnreachable(Object.freeze({ ...unreachable })),
		);
	}

	memoryUnbounded(): void {
		observeSafely(() => this.delegate.memoryUnbounded());
	}

	memoryUnknown(cause: unknown): void {
		observeSafely(() => this.delegate.memoryUnknown(observeFailure(cause)));
	}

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
}
