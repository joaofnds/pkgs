import { Clock, extensionIntervalMs } from "@joaofnds/flume";
import { NatsConnectionState } from "./nats-connection-state";

/** When a pull was sent, and how often the connection had dropped by then. */
export interface PullStart {
	readonly sentAtMs: number;
	readonly drops: number;
}

/**
 * The holder's view of a JetStream lease, which the server starts no earlier
 * than the pull that asked for the delivery.
 */
export class DeliveryLease {
	private anchoredAtMs: number;

	constructor(
		private readonly props: {
			pull: PullStart;
			leaseMs: number;
			clock: Clock;
			connection: NatsConnectionState;
			flush: () => Promise<void>;
		},
	) {
		this.anchoredAtMs = props.pull.sentAtMs;
	}

	fenced(): boolean {
		const { pull, leaseMs, clock, connection } = this.props;
		if (connection.drops !== pull.drops) return true;

		const unrenewedMs = clock.monotonicNow() - this.anchoredAtMs;
		return unrenewedMs > leaseMs - extensionIntervalMs(leaseMs);
	}

	async renew(send: () => void): Promise<void> {
		const sentAtMs = this.props.clock.monotonicNow();

		send();
		await this.props.flush();
		this.anchoredAtMs = sentAtMs;
	}
}
