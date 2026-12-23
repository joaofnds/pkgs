import {
	Clock,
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
import { sweepPermissions } from "./sweep-permissions";

const NO_READER = "no-reader";

type GroupConsumers = Awaited<ReturnType<RedisConnection["xInfoConsumers"]>>;

export class InstancePositions {
	private readonly permissions: SweepPermissions;
	/** Counts the control connection's connects, so two observations a reconnect separates read as made on different connections. */
	private connects = 0;

	constructor(
		private readonly control: RedisConnection,
		clock: Clock,
	) {
		this.permissions = sweepPermissions(clock);
		control.on("ready", () => {
			this.connects += 1;
		});
	}

	/** A group's idle time counts from its instance's last read or extension. */
	async observe(topic: Topic): Promise<PositionObservation> {
		const connection = String(this.connects);
		const read = await this.permissions.attempt(topic, (steps) =>
			steps.run(`read broadcast positions of ${topicStreamKey(topic)}`, () =>
				this.positionsOf(topic),
			),
		);

		return { connection, positions: read.status === "ran" ? read.value : [] };
	}

	async delete(position: InstancePosition): Promise<void> {
		const { topic } = position.subscription;

		await this.permissions.attempt(topic, (steps) =>
			steps.run(`delete broadcast positions of ${topicStreamKey(topic)}`, () =>
				this.destroyGroup(position),
			),
		);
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
