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
import { InjectedError } from "./injected-error";
import { InjectedHold } from "./injected-hold";

export class FakeRetentionSweep implements RetentionSweep {
	private readonly sweepHold = new InjectedHold();
	private readonly sweepErrors = new InjectedError();

	constructor(
		private readonly server: FakeServerState,
		private readonly connection: FakeConnection,
		private readonly clock: Clock,
	) {}

	failSweepsWith(error: unknown): () => void {
		return this.sweepErrors.inject(error);
	}

	holdSweeps(): () => void {
		return this.sweepHold.inject();
	}

	async sweep({
		topic,
		cutoffServerMs,
		signal,
		counted,
		parkings,
		expired,
	}: TopicSweep): Promise<void> {
		await this.sweepHold.untilReleased();

		this.connection.requireReadable();
		this.sweepErrors.throwIfInjected();

		if (signal.aborted) return;

		for (const gap of this.server.sweep(topic, cutoffServerMs)) counted(gap);

		for (const parking of parkings) {
			const count = this.server.expireParked(
				parking.subscription,
				parking.cutoffServerMs,
			);
			if (count > 0) {
				expired({ subscription: parking.subscription, count, bound: "exact" });
			}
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

	async recordLoss(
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
