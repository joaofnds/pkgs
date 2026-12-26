import { Event } from "@joaofnds/flume";

import { declines } from "./declines";

export function declinesEvent(id: string): (event: Event) => Promise<void> {
	return async (event) => {
		if (event.id === id) await declines();
	};
}
