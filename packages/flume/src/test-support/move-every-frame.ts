import { RedriveRules } from "../ports/parking-store";

export const MOVE_EVERY_FRAME: RedriveRules = {
	admit: () => {},
	choose: (entry) =>
		entry.kind === "frame"
			? { kind: "move", envelope: entry.frame }
			: { kind: "skip" },
};
