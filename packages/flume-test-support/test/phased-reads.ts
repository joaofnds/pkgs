import { StoredEvent, StoredEvents } from "../src/stored-events";

export class PhasedReads implements StoredEvents {
	readonly phases = new Set<string>();

	constructor(
		private readonly inner: StoredEvents,
		private readonly over: () => boolean,
	) {}

	async has(event: StoredEvent): Promise<boolean> {
		this.phases.add(this.over() ? "after it" : "before it is over");

		return this.inner.has(event);
	}
}
