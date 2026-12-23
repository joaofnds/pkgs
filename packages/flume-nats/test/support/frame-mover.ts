import { RedriveRules } from "@joaofnds/flume";

export const frameMover: RedriveRules = {
	admit: () => {},
	choose: (entry) =>
		entry.kind === "frame"
			? { kind: "move", envelope: entry.frame }
			: { kind: "skip" },
};
