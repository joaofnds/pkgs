import { RedriveRules } from "@joaofnds/flume";

/** Redrive rules that move every entry a frame can be read from. */
export const frameMover: RedriveRules = {
	admit: () => {},
	choose: (entry) =>
		entry.kind === "frame"
			? { kind: "move", envelope: entry.frame }
			: { kind: "skip" },
};
