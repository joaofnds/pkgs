import { Topic } from "../domain/topic";
import {
	InstancePosition,
	PositionActivity,
	PositionObservation,
} from "../ports/retention-sweep";

interface Sighting {
	readonly atMs: number;
	readonly connection: string;
	readonly activity: PositionActivity;
}

/** One quiet reading also shows a live position whose broker restarted or failed over, so only two readings a threshold apart on one connection show it dead. */
export class DeadPositions {
	private readonly sightings = new Map<string, Map<string, Sighting>>();

	judge(
		topic: Topic,
		observation: PositionObservation,
		atMs: number,
		thresholdMs: (position: InstancePosition) => number | undefined,
	): readonly InstancePosition[] {
		const earlier = this.sightings.get(topic.key()) ?? new Map();
		const kept = new Map<string, Sighting>();
		const dead: InstancePosition[] = [];

		for (const position of observation.positions) {
			const threshold = thresholdMs(position);
			if (threshold === undefined) continue;

			const key = keyOf(position);
			const first = earlier.get(key);
			const now = {
				atMs,
				connection: observation.connection,
				activity: position.activity,
			};
			if (first === undefined || !quietSince({ first, now })) {
				kept.set(key, now);
				continue;
			}

			kept.set(key, first);

			if (atMs - first.atMs >= threshold)
				dead.push({
					subscription: position.subscription,
					instanceId: position.instanceId,
				});
		}

		this.sightings.set(topic.key(), kept);

		return dead;
	}

	deleted(topic: Topic, position: InstancePosition): void {
		this.sightings.get(topic.key())?.delete(keyOf(position));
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
