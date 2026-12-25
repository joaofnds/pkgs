import { Topic } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";

export function deleteEveryPosition(server: FakeServer, topic: Topic): void {
	for (const position of server.state.listSubscriptions(topic)) {
		server.state.deletePosition(position);
	}
}
