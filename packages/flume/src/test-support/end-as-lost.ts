import { Subscription } from "../adapter";
import { FakeBroker } from "../testing/fake-broker";

export function endAsLost(broker: FakeBroker, sub: Subscription): void {
	broker.lose((affected) => affected.key() === sub.key());
}
