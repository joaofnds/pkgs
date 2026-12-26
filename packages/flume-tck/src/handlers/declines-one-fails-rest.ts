import { Event } from "@joaofnds/flume";

import { declines } from "./declines";
import { fails } from "./fails";

export function declinesOneFailsRest(
	id: string,
): (event: Event) => Promise<void> {
	return async (event) => {
		if (event.id === id) await declines();
		await fails();
	};
}
