import {
	Clock,
	ConsumerTerms,
	extensionIntervalMs,
	pause,
	Random,
	SettlementUnconfirmedError,
} from "@joaofnds/flume";
import { jittered } from "./jittered";
import { NatsConnectionState } from "./nats-connection-state";
import { Lease } from "./nats-delivered-message";

/** The shortest wait before a settlement nobody confirmed is sent again. */
const RETRY_DELAY_MS = 250;

interface RepeatTerms {
	readonly worthwhile: () => boolean;
	/** One of them aborts to end the wait before the next try. */
	readonly signals: readonly AbortSignal[];
}

/** The lease of a delivery the server gives to another instance once it ends, held by time since JetStream has no fencing token. */
export class DeliveryLease implements Lease {
	private anchoredAtMs: number;
	private handedBack = false;

	constructor(
		private readonly props: {
			/** When the pull that brought the delivery was sent, no later than the server started the lease. */
			readonly pulledAtMs: number;
			readonly terms: Pick<ConsumerTerms, "leaseMs">;
			readonly clock: Clock;
			readonly random: Random;
			readonly connection: Pick<NatsConnectionState, "reconnecting">;
		},
	) {
		this.anchoredAtMs = props.pulledAtMs;
	}

	fenced(): boolean {
		const { terms, clock } = this.props;
		const unrenewedMs = clock.monotonicNow() - this.anchoredAtMs;
		return unrenewedMs > terms.leaseMs - extensionIntervalMs(terms.leaseMs);
	}

	/**
	 * Sends the extension until the server confirms it, or the lease can no
	 * longer be counted on. A hand-back ends it, since an extension that lands
	 * after one takes the delivery again for a whole lease.
	 */
	async renew(extend: () => Promise<void>): Promise<void> {
		const { clock } = this.props;
		await this.untilConfirmed(
			async () => {
				if (this.handedBack) return;

				const sentAtMs = clock.monotonicNow();
				await extend();
				this.anchoredAtMs = sentAtMs;
			},
			{ worthwhile: () => !this.fenced(), signals: [] },
		);
	}

	/** Sends the acknowledgement until the server confirms it, for as long as a lease and never again once the signal aborts. */
	async acknowledge(
		send: () => Promise<void>,
		signal: AbortSignal,
	): Promise<void> {
		const { terms, clock } = this.props;
		const lastTryBeforeMs = clock.monotonicNow() + terms.leaseMs;
		await this.untilConfirmed(send, {
			worthwhile: () =>
				!signal.aborted && clock.monotonicNow() < lastTryBeforeMs,
			signals: [signal],
		});
	}

	/** Sends the hand-back once, since a repeat of one that landed takes the delivery from its next holder. */
	async handBack(send: () => Promise<void>): Promise<void> {
		this.handedBack = true;
		if (this.props.connection.reconnecting)
			throw new SettlementUnconfirmedError();

		await send();
	}

	/** Sends nothing while the connection is down, since the driver drops what it buffers until its last dial and sends the rest however late. */
	private async untilConfirmed(
		send: () => Promise<void>,
		{ worthwhile, signals }: RepeatTerms,
	): Promise<void> {
		const { clock, random, connection } = this.props;
		let unconfirmed = new SettlementUnconfirmedError();
		do {
			if (!connection.reconnecting) {
				try {
					return await send();
				} catch (cause) {
					if (!(cause instanceof SettlementUnconfirmedError)) throw cause;

					unconfirmed = cause;
				}
			}
			await pause(jittered(RETRY_DELAY_MS, random), { clock, signals });
		} while (worthwhile());

		throw unconfirmed;
	}
}
