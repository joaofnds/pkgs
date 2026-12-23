import { Event } from "../domain/event";
import { EventHandler } from "../domain/event-handler";

export class RecordingHandler implements EventHandler {
	private readonly recorded: Event[] = [];
	private failing = false;

	get events(): readonly Event[] {
		return this.recorded;
	}

	reset(): void {
		this.recorded.length = 0;
		this.failing = false;
	}

	fail(): void {
		this.failing = true;
	}

	succeed(): void {
		this.failing = false;
	}

	async handle(event: Event): Promise<void> {
		this.recorded.push(event);

		if (this.failing) throw new Error("intended test failure");
	}

	payloads(): unknown[] {
		return this.recorded.map((event) => event.payload);
	}
}
