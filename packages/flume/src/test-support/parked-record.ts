import { Subscription } from "../adapter";
import { DeadLetter } from "../domain/dead-letter";
import { FakeBroker } from "../testing/fake-broker";

export function parkedRecord(
	broker: FakeBroker,
	sub: Subscription,
): DeadLetter {
	return DeadLetter.parse(broker.server.parkedBy(sub)[0]);
}
