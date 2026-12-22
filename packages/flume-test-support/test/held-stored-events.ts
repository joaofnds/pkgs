import { StoredEvent, StoredEvents } from "../src/stored-events";

export interface StoredEventsHold {
	/** Resolves once a read has begun under the hold. */
	readonly reading: Promise<void>;
	release(): void;
}

/** Reads `inner`, and keeps back the answer of each read begun under a hold until its release, as a slow reply from the broker does. */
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

	/** Holds each read from now on, those begun after the release excepted. */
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
