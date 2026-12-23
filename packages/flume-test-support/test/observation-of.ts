import { InstancePosition, PositionObservation } from "@joaofnds/flume";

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
