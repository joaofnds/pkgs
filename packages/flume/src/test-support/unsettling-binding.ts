import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { DeliveryBinding } from "../testing/fake-delivered-message";

function unconfirmed(): never {
	throw new SettlementUnconfirmedError();
}

export const unsettlingBinding: DeliveryBinding = {
	isCurrent: () => true,
	publish: async () => {},
	settle: unconfirmed,
	handBack: unconfirmed,
	extend: unconfirmed,
};
