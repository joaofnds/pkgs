import { StoredEvents } from "../src/stored-events";

export class StubStoredEvents implements StoredEvents {
	private stored = false;
	private failure?: Error;

	async has(): Promise<boolean> {
		if (this.failure) throw this.failure;

		return this.stored;
	}

	findEveryEvent(): void {
		this.stored = true;
	}

	failReadsWith(failure: Error): void {
		this.failure = failure;
	}
}
