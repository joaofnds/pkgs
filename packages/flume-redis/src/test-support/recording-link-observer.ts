import { RedisLink } from "../redis-link";

type LinkEvent = readonly ["ready"] | readonly ["lost" | "dialFailed", unknown];

export class RecordingLinkObserver {
	readonly events: LinkEvent[] = [];

	constructor(link: RedisLink) {
		link.onReady(() => this.events.push(["ready"]));
		link.onLost((cause) => this.events.push(["lost", cause]));
		link.onDialFailed((cause) => this.events.push(["dialFailed", cause]));
	}
}
