import {
	ParkedEntry,
	RedriveChoice,
	RedriveRules,
} from "../ports/parking-store";
import { parkedMessage } from "./parked-message";
import { admitParking } from "./parking-admission";

/** Moves a subscription's parked originals while its entries hold it active, and keeps back what cannot run again. */
export const redriveRules: RedriveRules = {
	admit: admitParking,

	choose(entry: ParkedEntry): RedriveChoice {
		const message = parkedMessage(entry);
		if (message.kind === "undecodable" || message.cause === "invalid-envelope")
			return { kind: "skip" };

		return { kind: "move", envelope: message.body };
	},
};
