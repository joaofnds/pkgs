import { Envelope } from "@joaofnds/flume/adapter/testing";
import { FakeServer } from "@joaofnds/flume/testing";

import { StoredEvent, StoredEvents } from "../src/stored-events";

export class ServerStoredEvents implements StoredEvents {
	constructor(private readonly server: FakeServer) {}

	async has({ topic, eventId }: StoredEvent): Promise<boolean> {
		return this.server
			.publishedTo(topic)
			.some(({ body }) => Envelope.parse(body).id.value === eventId);
	}
}
