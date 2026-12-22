import { LinkObserver } from "../redis-link";

type LinkEvent = readonly ["ready"] | readonly ["lost" | "dialFailed", unknown];

export class RecordingLinkObserver implements LinkObserver {
	readonly events: LinkEvent[] = [];

	ready(): void {
		this.events.push(["ready"]);
	}

	lost(cause: unknown): void {
		this.events.push(["lost", cause]);
	}

	dialFailed(cause: unknown): void {
		this.events.push(["dialFailed", cause]);
	}
}
