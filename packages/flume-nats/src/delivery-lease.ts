import {
	Clock,
	extensionIntervalMs,
	SettlementUnconfirmedError,
} from "@joaofnds/flume";
import { elapsed } from "./elapsed";
import { NatsConnectionState } from "./nats-connection-state";
import { Lease } from "./nats-delivered-message";

/** How long to wait before an extension nobody confirmed is sent again. */
export const EXTENSION_RETRY_DELAY_MS = 250;

/** The lease of a delivery the server gives to another instance once it ends, held by time since JetStream has no fencing token. */
export class DeliveryLease implements Lease {
	private anchoredAtMs: number;

	constructor(
		private readonly props: {
			/** When the pull that brought the delivery was sent, no later than the server started the lease. */
			readonly pulledAtMs: number;
			readonly leaseMs: number;
			readonly clock: Clock;
			readonly connection: Pick<NatsConnectionState, "reconnecting">;
		},
	) {
		this.anchoredAtMs = props.pulledAtMs;
	}

	fenced(): boolean {
		const { leaseMs, clock } = this.props;
		const unrenewedMs = clock.monotonicNow() - this.anchoredAtMs;
		return unrenewedMs > leaseMs - extensionIntervalMs(leaseMs);
	}

	/**
	 * Sends the extension until the server confirms it, or the lease can no
	 * longer be counted on. It sends none while the connection is down, since
	 * the driver keeps each one and sends them all once it is back.
	 */
	async renew(extend: () => Promise<void>): Promise<void> {
		const { clock, connection } = this.props;
		let unconfirmed = new SettlementUnconfirmedError();
		do {
			if (!connection.reconnecting) {
				const sentAtMs = clock.monotonicNow();
				try {
					await extend();
					this.anchoredAtMs = sentAtMs;
					return;
				} catch (cause) {
					if (!(cause instanceof SettlementUnconfirmedError)) throw cause;

					unconfirmed = cause;
				}
			}
			await elapsed(EXTENSION_RETRY_DELAY_MS, clock);
		} while (!this.fenced());

		throw unconfirmed;
	}
}
