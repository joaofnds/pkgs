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

/**
 * Judges a topic's broadcast positions from this instance's observations. A
 * position is dead once two observations at least its threshold apart, on
 * the monotonic clock and on one connection, show no activity between them,
 * since one reading cannot tell a dead position from a live one the broker
 * restarted or failed over under. A dead position keeps its first sighting
 * until it is deleted, so a failed delete is tried again at the next
 * observation that still shows it quiet.
 */
export class DeadPositions {
	private readonly sightings = new Map<string, Map<string, Sighting>>();

	/** Takes an observation made at `atMs`, and returns the positions it shows dead. A position with no threshold is never judged. */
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

	/** Forgets a position deleted after it was judged dead, so a position created again under its name is judged from its own first sighting. */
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
