import { StoredEvent, StoredEvents } from "../src/stored-events";

export class FailingOnMiss implements StoredEvents {
	constructor(
		private readonly inner: StoredEvents,
		private readonly failure: Error,
	) {}

	async has(event: StoredEvent): Promise<boolean> {
		if (await this.inner.has(event)) return true;

		throw this.failure;
	}
}
