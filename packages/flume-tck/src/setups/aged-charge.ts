import { Event, Flume, Retention } from "@joaofnds/flume";
import {
	MIN_LEASE_MS,
	MIN_RETENTION_AGE_MS,
} from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { InstanceOptions } from "../drivers/case-instances";
import { latestRetryStartMs } from "../retry-curve";

export class AgedCharge {
	readonly app: Flume;
	private readonly handler: CollectingHandler;
	private readonly probe = new FakeProbe();

	private constructor(
		private readonly fixture: ContractFixture,
		react: (event: Event) => Promise<void>,
		options: InstanceOptions,
	) {
		this.app = fixture.instance({ ...options, probe: this.probe });
		this.handler = fixture.handler(react);
	}

	static async start(
		fixture: ContractFixture,
		react: (event: Event) => Promise<void>,
		options: InstanceOptions,
	): Promise<AgedCharge> {
		const aged = new AgedCharge(fixture, react, options);

		aged.app.topic(fixture.topic, {
			retention: Retention.untilAcknowledged({
				maxAgeMs: MIN_RETENTION_AGE_MS,
			}),
		});
		aged.app.on(fixture.subscription("charge"), aged.handler, {
			leaseMs: MIN_LEASE_MS,
		});
		await aged.app.start();

		return aged;
	}

	get outcome() {
		return {
			runs: this.handler.deliveryCounts,
			handled: this.probe.handledCalls.length,
			parked: this.probe.parkedCalls.map(({ cause }) => cause),
		};
	}

	untilSettledOrRetried(): Promise<void> {
		return this.pastFirstRetry(
			"the delivery settles or is retried",
			() =>
				this.probe.parkedCalls.length > 0 ||
				this.probe.handledCalls.length > 0 ||
				this.probe.ackFailedCalls.length > 0 ||
				this.probe.handBackFailedCalls.length > 0 ||
				this.handler.events.items.length > 1,
		);
	}

	untilParked(): Promise<void> {
		return this.fixture.poll(
			"the delivery parks",
			() => this.probe.parkedCalls.length > 0,
		);
	}

	untilHandledOrParkedAfter(parked: number): Promise<void> {
		return this.pastFirstRetry(
			"the delivery is parked or its retry acknowledged",
			() =>
				this.probe.parkedCalls.length > parked ||
				this.probe.handledCalls.length > 0,
		);
	}

	private pastFirstRetry(condition: string, met: () => boolean): Promise<void> {
		return this.fixture.poll(condition, met, {
			afterMs: latestRetryStartMs({
				failedAttempt: 1,
				retryLatenessMs: this.fixture.retryLatenessMs,
			}),
		});
	}
}
