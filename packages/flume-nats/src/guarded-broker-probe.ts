import { observeFailure, observeSafely } from "@joaofnds/flume";
import {
	BrokerProbe,
	ConsumerDegradation,
	ConsumerStall,
} from "./broker-probe";

export class GuardedBrokerProbe implements BrokerProbe {
	constructor(private readonly delegate: BrokerProbe) {}

	connected(): void {
		observeSafely(() => this.delegate.connected());
	}

	disconnected(): void {
		observeSafely(() => this.delegate.disconnected());
	}

	reconnected(): void {
		observeSafely(() => this.delegate.reconnected());
	}

	deliveryFailed(error: unknown): void {
		observeSafely(() => this.delegate.deliveryFailed(observeFailure(error)));
	}

	consumerStopped(stop: {
		readonly subject: string;
		readonly durable: string;
		readonly error: unknown;
	}): void {
		observeSafely(() =>
			this.delegate.consumerStopped(
				Object.freeze({
					subject: stop.subject,
					durable: stop.durable,
					error: observeFailure(stop.error),
				}),
			),
		);
	}

	consumerStalled(stall: ConsumerStall): void {
		observeSafely(() =>
			this.delegate.consumerStalled(
				Object.freeze({
					subject: stall.subject,
					durable: stall.durable,
					reason: stall.reason,
					occurrences: stall.occurrences,
					consecutive: stall.consecutive,
				}),
			),
		);
	}

	consumerDegraded(degradation: ConsumerDegradation): void {
		observeSafely(() =>
			this.delegate.consumerDegraded(
				Object.freeze({
					subject: degradation.subject,
					durable: degradation.durable,
					reason: degradation.reason,
					occurrences: degradation.occurrences,
				}),
			),
		);
	}
}
