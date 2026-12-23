import {
	FlumeInstance,
	InstancePosition,
	LostResource,
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweepPermissions,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { GapRecordStore, } from "./gap-record-store";
import {
	isMissing,
	meetsAnotherWrite,
} from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import {
	gapRecordSubject,
	instancePositionName,
	topicStreamName,
} from "./nats-names";
import { deniedPermission } from "./publish-failure";
import { RecordedPurge } from "./recorded-purge";
import { topicBacklog } from "./topic-backlog";

/** The connection of an observation that reads nothing from the server. */
const SERVER_JUDGED = "server-judged";

export class NatsRetentionSweep implements RetentionSweep {
	private readonly permissions = new SweepPermissions(deniedPermission);
	private readonly records: GapRecordStore;
	private readonly purge: RecordedPurge;

	constructor(
		private readonly session: () => JetStreamSession,
		instance: Pick<FlumeInstance, "clock" | "random">,
	) {
		this.records = new GapRecordStore(session, instance);
		this.purge = new RecordedPurge(session, this.records);
	}

	/**
	 * Observes no position, since the server judges them: each broadcast
	 * consumer's `inactive_threshold` is the broadcast threshold, and the
	 * server removes a dead instance's consumer once that threshold passes
	 * with no pull, after the ack wait of any delivery it still held.
	 */
	async observePositions(): Promise<PositionObservation> {
		return { connection: SERVER_JUDGED, positions: [] };
	}

	/** Deleting a consumer the server or another instance removed first, or one on a stream a retire deleted, succeeds. */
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

	/** A refusal for permission that no purge step holds back refuses the whole sweep of the topic. */
	async sweep(sweep: TopicSweep): Promise<void> {
		const steps = this.permissions.steps(sweep.topic);

		try {
			await steps.run(gapRecordSubject(sweep.topic), () =>
				this.purge.run(sweep, steps),
			);
		} catch (cause) {
			if (meetsAnotherWrite(cause)) return;

			throw cause;
		}

		const refusal = steps.refusal();
		if (refusal !== undefined) throw refusal;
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
}
