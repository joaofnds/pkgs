import { JsonCodec, Subscription } from "@joaofnds/flume";
import { DeadLetter, Envelope, FakeServer } from "@joaofnds/flume/testing";

const codec = new JsonCodec();

export function parkedPayload(server: FakeServer, sub: Subscription) {
	const [{ body }] = server.publishedTo(sub.parkingAddress());

	return codec.decode(Envelope.parse(DeadLetter.parse(body).body).payload);
}
