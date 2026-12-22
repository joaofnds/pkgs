import { InstancePosition, PositionObservation } from "@joaofnds/flume";

/** An observation of `positions`, each quiet since the last. */
export function observationOf(
	positions: readonly InstancePosition[],
	connection = "connection",
): PositionObservation {
	return {
		connection,
		positions: positions.map((position) => ({
			...position,
			activity: { kind: "marked", mark: "unchanged" },
		})),
	};
}
