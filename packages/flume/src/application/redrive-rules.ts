import { SubscriptionAddress } from "../domain/subscription-address";
import {
	ParkedEntry,
	RedriveChoice,
	RedriveRules,
} from "../ports/parking-store";
import { parkedMessage } from "./parked-message";
import { admitParking } from "./parking-admission";

export function redriveRulesFor(address: SubscriptionAddress): RedriveRules {
	return {
		admit: (entries) => admitParking(address, entries),
		choose: redriveChoice,
	};
}

function redriveChoice(entry: ParkedEntry): RedriveChoice {
	const message = parkedMessage(entry);
	if (message.kind === "undecodable" || message.cause === "invalid-envelope") {
		return { kind: "skip" };
	}

	return { kind: "move", envelope: message.body };
}
