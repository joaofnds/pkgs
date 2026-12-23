import { type Event, type EventHandler, type HandlerContext } from "../index";
import { pendingUntil } from "../testing/pending-until";

export class AbortObeyingHandler implements EventHandler {
	handle(_event: Event, { signal }: HandlerContext): Promise<void> {
		return pendingUntil(signal);
	}
}
