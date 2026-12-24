import { Topic } from "../index";
import { SettlementFaults } from "../testing/settlement-faults";
import { HeldAcknowledgement } from "./held-acknowledgement";
import { jsonEnvelope } from "./json-envelope";

export function heldOrdersDelivery(): HeldAcknowledgement {
	return new HeldAcknowledgement({
		topic: new Topic("orders"),
		id: "7",
		body: jsonEnvelope({}),
		deliveryCount: 1,
		storedAtServerMs: 0,
		route: "topic",
		faults: new SettlementFaults(),
	});
}
