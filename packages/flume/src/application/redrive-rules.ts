import {
	ParkedEntry,
	RedriveChoice,
	RedriveRules,
} from "../ports/parking-store";
import { parkedMessage } from "./parked-message";
import { admitParking } from "./parking-admission";

export const redriveRules: RedriveRules = {
	admit: admitParking,

	choose(entry: ParkedEntry): RedriveChoice {
		const message = parkedMessage(entry);
		if (
			message.kind === "undecodable" ||
			message.cause === "invalid-envelope"
		) {
			return { kind: "skip" };
		}

		return { kind: "move", envelope: message.body };
	},
};
