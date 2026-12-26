import { Event } from "@joaofnds/flume";

import { fails } from "./fails";

export async function failsFirstAttempt({
	deliveryCount,
}: Pick<Event, "deliveryCount">): Promise<void> {
	if (deliveryCount === 1) await fails();
}
