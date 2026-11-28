import { MAX_MANIFEST_TOPICS } from "@joaofnds/flume";

export type SaturationTopology = "independent" | "shared";

export function saturationRamp(
	cores: number,
	fast: boolean,
	topology: SaturationTopology,
): number[] {
	const ceiling =
		topology === "independent" ? Math.min(cores, MAX_MANIFEST_TOPICS) : cores;
	const widths = fast ? [1, 2] : [1, 2, 4, 8, 12, ceiling];
	return [...new Set(widths.filter((width) => width <= ceiling))].sort(
		(a, b) => a - b,
	);
}
