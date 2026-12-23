import { DeadLetter } from "../domain/dead-letter";
import { Subscription } from "../index";
import { FakeBroker } from "../testing/fake-broker";

export function parkedRecord(
	broker: FakeBroker,
	sub: Subscription,
): DeadLetter {
	return DeadLetter.parse(broker.parkedBy(sub)[0].body);
}
