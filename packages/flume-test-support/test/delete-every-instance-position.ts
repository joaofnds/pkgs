import { Topic } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";

export function deleteEveryInstancePosition(
	server: FakeServer,
	topic: Topic,
): void {
	for (const position of server.state.instancePositions(topic, 0)) {
		server.state.deleteInstancePosition(position);
	}
}
