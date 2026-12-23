import {
	FlumeInstance,
	InstancePosition,
	LostResource,
	PermittedSteps,
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweepPermissions,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { GapRecordStore } from "./gap-record-store";
import { isMissing, meetsAnotherWrite } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import {
	gapRecordSubject,
	instancePositionName,
	topicStreamName,
} from "./nats-names";
import { deniedPermission } from "./publish-failure";
import { RecordedPurge } from "./recorded-purge";
import { topicBacklog } from "./topic-backlog";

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

	/** The server judges positions itself: each broadcast consumer's `inactive_threshold` is the broadcast threshold. */
	async observePositions(): Promise<PositionObservation> {
		return { connection: SERVER_JUDGED, positions: [] };
	}

	async deleteInstancePosition(position: InstancePosition): Promise<void> {
		const { manager } = this.session();
		try {
			await manager.consumers.delete(
				topicStreamName(position.subscription.topic),
				instancePositionName(position),
			);
		} catch (cause) {
			if (!isMissing(cause)) throw cause;
		}
	}

	sweep(sweep: TopicSweep): Promise<void> {
		return this.permissions.attempt(sweep.topic, (steps) =>
			this.sweepPermitted(steps, sweep),
		);
	}

	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.records.lost(subscription, resource);
	}

	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		return this.records.gaps(topic);
	}

	backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		return topicBacklog(this.session().manager, topic);
	}

	private async sweepPermitted(
		steps: PermittedSteps,
		sweep: TopicSweep,
	): Promise<void> {
		try {
			await steps.run(`record gaps in ${gapRecordSubject(sweep.topic)}`, () =>
				this.purge.run(sweep, steps),
			);
		} catch (cause) {
			if (!meetsAnotherWrite(cause)) throw cause;
		}
	}
}
