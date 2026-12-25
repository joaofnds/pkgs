import { Topic } from "../index";
import { FakeServer } from "../testing/fake-server";

export function appendCopies(
	server: FakeServer,
	topic: Topic,
	count: number,
): void {
	for (let index = 0; index < count; index += 1) {
		server.state.append(topic, new Uint8Array([index]), 0);
	}
}
