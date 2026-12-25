import { Event } from "../domain/event";
import { EventHandler } from "../domain/event-handler";
import { InjectedError } from "./injected-error";

export class RecordingHandler implements EventHandler {
	private recorded: Event[] = [];
	private failures = new InjectedError();

	get events(): readonly Event[] {
		return this.recorded;
	}

	get payloads(): readonly unknown[] {
		return this.recorded.map((event) => event.payload);
	}

	/** Every run throws until the returned function is called. */
	fail(error: unknown = new Error("intended test failure")): () => void {
		return this.failures.inject(error);
	}

	reset(): void {
		this.recorded = [];
		this.failures = new InjectedError();
	}

	async handle(event: Event): Promise<void> {
		this.recorded.push(event);

		this.failures.throwIfInjected();
	}
}
