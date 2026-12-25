import { JsonCodec } from "@joaofnds/flume";
import { Subscription } from "@joaofnds/flume/adapter";
import { DeadLetter, Envelope } from "@joaofnds/flume/adapter/testing";
import { FakeServer } from "@joaofnds/flume/testing";

const codec = new JsonCodec();

export function parkedPayload(server: FakeServer, sub: Subscription) {
	const [frame] = server.state.parkedBy(sub);
	return codec.decode(Envelope.parse(DeadLetter.parse(frame).body).payload);
}
