import { StoredEvents } from "../src/stored-events";

/** Answers that the broker stores no event, until told to fail its reads. */
export class StubStoredEvents implements StoredEvents {
	private failure?: Error;

	async has(): Promise<boolean> {
		if (this.failure) throw this.failure;

		return false;
	}

	failReadsWith(failure: Error): void {
		this.failure = failure;
	}
}
