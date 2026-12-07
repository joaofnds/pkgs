import { observeFailure, observeSafely } from "@joaofnds/flume";
import { BrokerProbe, RedisUnreachableConfirmation } from "./broker-probe";

export class GuardedBrokerProbe implements BrokerProbe<unknown> {
	constructor(private readonly delegate: BrokerProbe) {}

	nodeSizeUnknown(cause: unknown): void {
		observeSafely(() => this.delegate.nodeSizeUnknown?.(observeFailure(cause)));
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void {
		observeSafely(() =>
			this.delegate.confirmUnreachable?.(Object.freeze({ ...unreachable })),
		);
	}

	memoryUnbounded(): void {
		observeSafely(() => this.delegate.memoryUnbounded?.());
	}

	connected(): void {
		observeSafely(() => this.delegate.connected());
	}

	disconnected(): void {
		observeSafely(() => this.delegate.disconnected());
	}

	reconnected(): void {
		observeSafely(() => this.delegate.reconnected());
	}
}
