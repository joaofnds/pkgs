import { StoredEvent, StoredEvents } from "../src/stored-events";

export interface StoredEventsHold {
	readonly reading: Promise<void>;
	release(): void;
}

export class HeldStoredEvents implements StoredEvents {
	private readonly holds: {
		began(): void;
		readonly released: Promise<void>;
	}[] = [];

	constructor(private readonly inner: StoredEvents) {}

	async has(event: StoredEvent): Promise<boolean> {
		const hold = this.holds.at(-1);
		const found = await this.inner.has(event);

		hold?.began();
		await hold?.released;

		return found;
	}

	hold(): StoredEventsHold {
		const reading = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const hold = { began: reading.resolve, released: released.promise };

		this.holds.push(hold);

		return {
			reading: reading.promise,
			release: () => {
				this.holds.splice(this.holds.indexOf(hold), 1);
				released.resolve();
			},
		};
	}
}
