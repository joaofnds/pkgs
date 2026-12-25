import { RedriveRules } from "@joaofnds/flume/adapter";

export const frameMover: RedriveRules = {
	admit: () => {},
	choose: (entry) =>
		entry.kind === "frame"
			? { kind: "move", envelope: entry.frame }
			: { kind: "skip" },
};
