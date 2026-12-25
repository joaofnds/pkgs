import { RedriveRules } from "@joaofnds/flume/adapter";

export function movingOnly(frame: string): RedriveRules {
	return {
		admit: () => {},
		choose: (entry) =>
			entry.kind === "frame" && new TextDecoder().decode(entry.frame) === frame
				? { kind: "move", envelope: entry.frame }
				: { kind: "skip" },
	};
}
