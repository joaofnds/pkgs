import { Envelope } from "../domain/envelope";
import { FakeBroker } from "../testing/fake-broker";

export function heldEventIds(broker: FakeBroker): string[] {
	return broker.heldPublishes.map((held) => Envelope.parse(held.body).id.value);
}
