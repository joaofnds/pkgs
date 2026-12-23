import { Topic } from "../index";
import { FakeClock } from "../testing/fake-clock";
import {
	FakeDeliveredMessage,
	type FakeDelivery,
} from "../testing/fake-delivered-message";
import { SettlementFaults } from "../testing/settlement-faults";
import { jsonEnvelope } from "./json-envelope";

export function userCreatedDelivery(
	clock: FakeClock,
	overrides: Partial<FakeDelivery> = {},
): FakeDeliveredMessage {
	return new FakeDeliveredMessage({
		topic: new Topic("user.created"),
		id: "7",
		body: jsonEnvelope({}),
		deliveryCount: 1,
		storedAtServerMs: clock.now().getTime(),
		route: "topic",
		faults: new SettlementFaults(),
		...overrides,
	});
}
