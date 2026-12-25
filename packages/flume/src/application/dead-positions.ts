import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import {
	InstancePosition,
	PositionActivity,
	PositionObservation,
} from "../ports/retention-sweep";

export interface DeadPositionsOptions {
	readonly instanceId: string;
	readonly clock: Clock;
}

interface PositionSearch {
	readonly topic: Topic;
	readonly thresholds: ReadonlyMap<string, number>;
	readonly observe: () => Promise<PositionObservation>;
}

interface Sighting {
	readonly atMs: number;
	readonly connection: string;
	readonly activity: PositionActivity;
}

export class DeadPositions {
	private readonly instanceId: string;
	private readonly clock: Clock;
	private readonly sightings = new Map<string, Map<string, Sighting>>();

	constructor({ instanceId, clock }: DeadPositionsOptions) {
		this.instanceId = instanceId;
		this.clock = clock;
	}

	async find({
		topic,
		thresholds,
		observe,
	}: PositionSearch): Promise<readonly InstancePosition[]> {
		const atMs = this.clock.monotonicNow();
		const { connection, positions } = await observe();
		const earlier = this.sightings.get(topic.name);
		const kept = new Map<string, Sighting>();
		const dead: InstancePosition[] = [];

		for (const { subscription, instanceId, activity } of positions) {
			const thresholdMs = thresholds.get(subscription.key());
			if (thresholdMs === undefined || instanceId === this.instanceId) continue;

			const position = { subscription, instanceId };
			const key = keyOf(position);
			const now = { atMs, connection, activity };
			const seen = earlier?.get(key);
			const first =
				seen !== undefined && quietSince({ first: seen, now }) ? seen : now;

			kept.set(key, first);

			if (atMs - first.atMs >= thresholdMs) dead.push(position);
		}

		this.sightings.set(topic.name, kept);

		return dead;
	}

	deleted(topic: Topic, position: InstancePosition): void {
		this.sightings.get(topic.name)?.delete(keyOf(position));
	}
}

function keyOf({ subscription, instanceId }: InstancePosition): string {
	return JSON.stringify([subscription.key(), instanceId]);
}

function quietSince({
	first,
	now,
}: {
	readonly first: Sighting;
	readonly now: Sighting;
}): boolean {
	if (first.connection !== now.connection) return false;

	const { activity } = now;
	if (activity.kind === "idle") return activity.idleMs >= now.atMs - first.atMs;

	return (
		first.activity.kind === "marked" && first.activity.mark === activity.mark
	);
}
