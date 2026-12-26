import { Clock, Topic } from "@joaofnds/flume";
import {
	InstancePosition,
	ObservedPosition,
	PositionActivity,
	PositionObservation,
	SweepPermissions,
} from "@joaofnds/flume/adapter";

import { RedisConnection } from "./redis-connection";
import { topicStreamKey } from "./redis-keys";
import {
	instancePositionGroup,
	maybeInstancePositionOfGroup,
} from "./redis-position";
import { isErrorCode } from "./reply-codes";
import { destroyGroup, groupsOf, requireDeleted } from "./stream-groups";
import { sweepPermissions } from "./sweep-permissions";

const NO_READER = "no-reader";

type GroupConsumers = Awaited<ReturnType<RedisConnection["xInfoConsumers"]>>;

export class InstancePositions {
	private readonly permissions: SweepPermissions;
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
		const stream = topicStreamKey(position.subscription.topic);
		await this.permissions.attempt(position.subscription.topic, (steps) =>
			steps.run(`delete broadcast positions of ${stream}`, () =>
				destroyGroup(this.control, {
					stream,
					group: instancePositionGroup(position),
				}),
			),
		);
	}

	private async positionsOf(topic: Topic): Promise<ObservedPosition[]> {
		const stream = topicStreamKey(topic);
		const positions: ObservedPosition[] = [];

		for (const group of await groupsOf(this.control, stream)) {
			const position = maybeInstancePositionOfGroup(topic, group.name);
			if (position === undefined) continue;

			const consumers = await this.maybeConsumersOf({
				stream,
				group: group.name,
			});
			if (consumers === undefined) continue;

			const activity = activityOf(consumers, position.instanceId);

			positions.push({ ...position, activity });
		}

		return positions;
	}

	private async maybeConsumersOf({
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

			await requireDeleted(this.control, stream, cause);

			return undefined;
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
