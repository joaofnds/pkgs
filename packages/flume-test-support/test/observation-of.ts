import { InstancePosition, PositionObservation } from "@joaofnds/flume/adapter";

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
