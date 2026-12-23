import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import {
	InstancePosition,
	LostResource,
	PositionObservation,
	RetentionSweep,
	SubscriptionBacklog,
	SubscriptionGaps,
	TopicSweep,
} from "../ports/retention-sweep";
import { FakeConnection } from "./fake-connection";
import { FakeServerState } from "./fake-server-state";

export class FakeRetentionSweep implements RetentionSweep {
	private started = 0;
	private sweepError: unknown;
	private released: Promise<void> = Promise.resolve();

	constructor(
		private readonly server: FakeServerState,
		private readonly connection: FakeConnection,
		private readonly clock: Clock,
	) {}

	get sweeps(): number {
		return this.started;
	}

	failSweepsWith(error: unknown): void {
		this.sweepError = error;
	}

	holdSweeps(): () => void {
		const released = Promise.withResolvers<void>();

		this.released = released.promise;

		return () => released.resolve();
	}

	async sweep({
		topic,
		cutoffServerMs,
		signal,
		counted,
		parkings,
		expired,
	}: TopicSweep): Promise<void> {
		this.connection.requireReadable();

		this.started += 1;
		await this.released;

		this.connection.requireReadable();

		if (this.sweepError !== undefined) throw this.sweepError;

		if (signal.aborted) return;

		for (const gap of this.server.sweep(topic, cutoffServerMs)) counted(gap);

		for (const parking of parkings) {
			const { subscription } = parking;
			const count = this.server.expireParked(
				subscription,
				parking.cutoffServerMs,
			);

			if (count > 0) expired({ subscription, count, bound: "exact" });
		}
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		this.connection.requireReadable();

		return this.server.gaps(topic);
	}

	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		this.connection.requireReadable();

		return this.server.backlog(topic);
	}

	async lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		this.connection.requireReadable();

		this.server.lost(subscription, resource);
	}

	async observePositions(topic: Topic): Promise<PositionObservation> {
		this.connection.requireReadable();

		return {
			connection: this.connection.name,
			positions: this.server.instancePositions(
				topic,
				this.clock.monotonicNow(),
			),
		};
	}

	async deleteInstancePosition(position: InstancePosition): Promise<void> {
		this.connection.requireReadable();

		this.server.deleteInstancePosition(position);
	}
}
