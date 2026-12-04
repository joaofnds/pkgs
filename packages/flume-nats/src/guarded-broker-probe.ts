import { observeFailure, observeSafely } from "@joaofnds/flume";
import {
	BrokerProbe,
	ConsumerDegradation,
	ConsumerStall,
	DeliveryFailure,
	NatsDeliveryGap,
	ParkingIncident,
	RetryFallback,
} from "./broker-probe";

export class GuardedBrokerProbe implements BrokerProbe {
	constructor(private readonly delegate: BrokerProbe) {}

	policyFailed(cause: unknown): void {
		observeSafely(() => this.delegate.policyFailed?.(observeFailure(cause)));
	}

	parkingStalled(incident: ParkingIncident) {
		observeSafely(() =>
			this.delegate.parkingStalled?.(Object.freeze({ ...incident })),
		);
	}

	deliveryGap(gap: NatsDeliveryGap): void {
		observeSafely(() => this.delegate.deliveryGap?.(Object.freeze({ ...gap })));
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

	statusWatchFailed(cause: unknown): void {
		observeSafely(() => this.delegate.statusWatchFailed(observeFailure(cause)));
	}

	abandonedConnectionFailed(cause: unknown): void {
		observeSafely(() =>
			this.delegate.abandonedConnectionFailed(observeFailure(cause)),
		);
	}

	retryFallback(fallback: RetryFallback): void {
		observeSafely(() =>
			this.delegate.retryFallback?.(
				Object.freeze({ owner: fallback.owner, reason: fallback.reason }),
			),
		);
	}

	deliveryFailed(failure: DeliveryFailure): void {
		observeSafely(() => {
			const { subject, durable, name, message } = failure;
			const identity = {
				subject,
				durable,
				name,
				message,
				...(failure.parkingRetained && { parkingRetained: true as const }),
			};
			const observation: DeliveryFailure =
				failure.stage === "pull"
					? {
							...identity,
							stage: "pull",
							dispatchEntered: false,
						}
					: {
							...identity,
							stage: "delivery",
							dispatchEntered: failure.dispatchEntered,
							...(failure.position === undefined
								? {}
								: { position: failure.position }),
						};
			return this.delegate.deliveryFailed(Object.freeze(observation));
		});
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
