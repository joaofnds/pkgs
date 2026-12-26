import { Clock, Random } from "@joaofnds/flume";
import {
	ConsumerTerms,
	Deadline,
	extensionIntervalMs,
	pause,
	SettlementUnconfirmedError,
} from "@joaofnds/flume/adapter";

import { jittered } from "./jittered";
import { NatsConnectionState } from "./nats-connection-state";
import { Lease } from "./nats-delivered-message";

const RETRY_DELAY_MS = 250;

interface RepeatTerms {
	readonly worthwhile: () => boolean;
	readonly signals: readonly AbortSignal[];
}

export class DeliveryLease implements Lease {
	private anchoredAtMs: number;
	private handedBack = false;

	constructor(
		private readonly props: {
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

	async renew(extend: () => Promise<void>): Promise<void> {
		await this.untilConfirmed(
			async () => {
				if (this.handedBack) return;

				const sentAtMs = this.props.clock.monotonicNow();

				await extend();
				this.anchoredAtMs = sentAtMs;
			},
			{ worthwhile: () => !this.fenced(), signals: [] },
		);
	}

	async acknowledge(
		send: () => Promise<void>,
		signal: AbortSignal,
	): Promise<void> {
		const { terms, clock } = this.props;
		const leaseEnd = new Deadline(clock, terms.leaseMs);

		await this.untilConfirmed(send, {
			worthwhile: () => !signal.aborted && !leaseEnd.passed,
			signals: [signal],
		});
	}

	async handBack(send: () => Promise<void>): Promise<void> {
		this.handedBack = true;

		if (this.props.connection.reconnecting) {
			throw new SettlementUnconfirmedError();
		}

		await send();
	}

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
