import { Event, EventHandler } from "@joaofnds/flume";

export class CallbackHandler implements EventHandler {
	constructor(private readonly react: (event: Event) => Promise<void>) {}

	handle(event: Event): Promise<void> {
		return this.react(event);
	}
}
