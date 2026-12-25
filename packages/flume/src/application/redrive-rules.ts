import { DeadLetter } from "../domain/dead-letter";
import { SubscriptionAddress } from "../domain/subscription-address";
import {
	ParkedEntry,
	RedriveChoice,
	RedriveRules,
} from "../ports/parking-store";
import { deadLetterIn } from "./parked-message";
import { admitParking } from "./parking-admission";

export function redriveRulesFor(address: SubscriptionAddress): RedriveRules {
	return {
		admit: (entries) => admitParking(address, entries),
		choose: redriveChoice,
	};
}

function redriveChoice(entry: ParkedEntry): RedriveChoice {
	const letter = deadLetterIn(entry);
	if (
		!(letter instanceof DeadLetter) ||
		letter.details.source.cause === "invalid-envelope"
	) {
		return { kind: "skip" };
	}

	return { kind: "move", envelope: letter.body };
}
