import {
	InstancePosition,
	ObservedPosition,
	PositionActivity,
	PositionObservation,
	SweepPermissions,
	Topic,
} from "@joaofnds/flume";
import { RedisConnection } from "./redis-connection";
import { topicStreamKey } from "./redis-keys";
import {
	instancePositionGroup,
	instancePositionOfGroup,
} from "./redis-position";
import { isErrorCode } from "./reply-codes";
import { groupsOf, streamDeleted } from "./stream-groups";

/** The mark of a broadcast group with no consumer, which stays the same for as long as no instance reads the group. */
const NO_READER = "no-reader";

type GroupConsumers = Awaited<ReturnType<RedisConnection["xInfoConsumers"]>>;

/** The broadcast groups the instances of a topic read, one for each instance of a subscription. */
export class InstancePositions {
	private readonly permissions = new SweepPermissions((cause) =>
		isErrorCode(cause, "NOPERM"),
	);
	/** Counts the control connection's connects, so two observations a reconnect separates read as made on different connections. */
	private connects = 0;

	constructor(private readonly control: RedisConnection) {
		control.on("ready", () => {
			this.connects += 1;
		});
	}

	/** A group's idle time counts from its instance's last read or extension, and a group no instance reads shows no reader. A refusal for permission is reported once, and later observations of the topic show no position. */
	async observe(topic: Topic): Promise<PositionObservation> {
		const connection = String(this.connects);
		const steps = this.permissions.steps(topic);
		const positions = await steps.run("observe", () => this.positionsOf(topic));
		const refusal = steps.refusal();
		if (refusal !== undefined) throw refusal;

		return { connection, positions: positions ?? [] };
	}

	/** Destroying a group another instance destroyed first, or one on a stream a retire deleted, succeeds. A refusal for permission is reported once, and later deletes on the topic are skipped. */
	async delete(position: InstancePosition): Promise<void> {
		const steps = this.permissions.steps(position.subscription.topic);

		await steps.run("destroy", () => this.destroyGroup(position));

		const refusal = steps.refusal();
		if (refusal !== undefined) throw refusal;
	}

	private async positionsOf(topic: Topic): Promise<ObservedPosition[]> {
		const stream = topicStreamKey(topic);
		const positions: ObservedPosition[] = [];

		for (const { name } of await groupsOf(this.control, stream)) {
			const position = instancePositionOfGroup(topic, name);
			if (position === undefined) continue;

			const consumers = await this.consumersOf({ stream, group: name });
			if (consumers === undefined) continue;

			const activity = activityOf(consumers, position.instanceId);

			positions.push({ ...position, activity });
		}

		return positions;
	}

	/** None at all for a group destroyed since the listing. */
	private async consumersOf({
		stream,
		group,
	}: {
		readonly stream: string;
		readonly group: string;
	}): Promise<GroupConsumers | undefined> {
		try {
			return await this.control.xInfoConsumers(stream, group);
		} catch (cause) {
			if (isErrorCode(cause, "NOGROUP")) return undefined;

			if (await streamDeleted(this.control, stream)) return undefined;

			throw cause;
		}
	}

	private async destroyGroup(position: InstancePosition): Promise<void> {
		const stream = topicStreamKey(position.subscription.topic);
		try {
			await this.control.xGroupDestroy(stream, instancePositionGroup(position));
		} catch (cause) {
			if (!(await streamDeleted(this.control, stream))) throw cause;
		}
	}
}

function activityOf(
	consumers: GroupConsumers,
	instanceId: string,
): PositionActivity {
	const reader = consumers.find(({ name }) => name === instanceId);

	return reader === undefined
		? { kind: "marked", mark: NO_READER }
		: { kind: "idle", idleMs: reader.idle };
}
