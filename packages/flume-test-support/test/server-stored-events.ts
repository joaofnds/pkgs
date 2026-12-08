import { Envelope, FakeServer } from "@joaofnds/flume/testing";
import { StoredEvent, StoredEvents } from "../src/stored-events";

/** Reads the events published to the fake server, as an adapter's test reads its broker's stream. */
export class ServerStoredEvents implements StoredEvents {
	constructor(private readonly server: FakeServer) {}

	async has({ topic, eventId }: StoredEvent): Promise<boolean> {
		return this.server
			.publishedTo(topic)
			.some(({ body }) => Envelope.parse(body).id.value === eventId);
	}
}
