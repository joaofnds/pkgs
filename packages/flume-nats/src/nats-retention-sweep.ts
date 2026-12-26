import { LostResource, Topic } from "@joaofnds/flume";
import {
	FlumeInstance,
	InstancePosition,
	PermittedSteps,
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweepPermissions,
	TopicSweep,
} from "@joaofnds/flume/adapter";

import { GapRecordStore } from "./gap-record-store";
import { maybeMissing } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { instancePositionName, topicStreamName } from "./nats-names";
import { RecordedPurge } from "./recorded-purge";
import { deniedPermission, meetsAnotherWrite } from "./request-failures";
import { topicBacklog } from "./topic-backlog";
import { topicSweep, topologyRead, topologyWrite } from "./topology-refusal";

const SERVER_JUDGED = "server-judged";

export class NatsRetentionSweep implements RetentionSweep {
	private readonly permissions: SweepPermissions;
	private readonly records: GapRecordStore;
	private readonly purge: RecordedPurge;

	constructor(
		private readonly session: () => JetStreamSession,
		instance: Pick<FlumeInstance, "clock" | "random">,
	) {
		this.permissions = new SweepPermissions({
			clock: instance.clock,
			deniedPermission,
		});
		this.records = new GapRecordStore(session, instance);
		this.purge = new RecordedPurge(session, this.records);
	}

	async observePositions(): Promise<PositionObservation> {
		return { connection: SERVER_JUDGED, positions: [] };
	}

	async deleteInstancePosition(position: InstancePosition): Promise<void> {
		const { manager, state } = this.session();
		await topicSweep(state, async () => {
			await maybeMissing(() =>
				manager.consumers.delete(
					topicStreamName(position.subscription.topic),
					instancePositionName(position),
				),
			);
		});
	}

	async sweep(sweep: TopicSweep): Promise<void> {
		await topicSweep(this.session().state, () =>
			this.permissions.attempt(sweep.topic, (steps) =>
				this.sweepPermitted(steps, sweep),
			),
		);
	}

	recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return topologyWrite(() => this.records.recordLoss(subscription, resource));
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		return topologyRead(this.session().state, () => this.records.gaps(topic));
	}

	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		const { manager, state } = this.session();
		return topologyRead(state, () => topicBacklog(manager, topic));
	}

	private async sweepPermitted(
		steps: PermittedSteps,
		sweep: TopicSweep,
	): Promise<void> {
		try {
			await steps.run(`sweep ${topicStreamName(sweep.topic)}`, () =>
				this.purge.run(sweep, steps),
			);
		} catch (cause) {
			if (!meetsAnotherWrite(cause)) throw cause;
		}
	}
}
