import { Envelope } from "../domain/envelope";
import { FakeBroker } from "../testing/fake-broker";

export function publishedEnvelope(broker: FakeBroker, index = 0): Envelope {
	return Envelope.parse(broker.published[index].body);
}
