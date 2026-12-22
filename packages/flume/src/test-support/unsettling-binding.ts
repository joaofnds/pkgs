import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { DeliveryBinding } from "../testing/fake-delivered-message";

function unconfirmed(): never {
	throw new SettlementUnconfirmedError();
}

/** Stores a dead letter and confirms nothing after it, as a connection that drops in between does. */
export const unsettlingBinding: DeliveryBinding = {
	isCurrent: () => true,
	publish: async () => {},
	settle: unconfirmed,
	handBack: unconfirmed,
	extend: unconfirmed,
};
