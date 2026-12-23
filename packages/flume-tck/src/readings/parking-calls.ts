import { Flume } from "@joaofnds/flume";
import { outcomeOf } from "./outcome-of";

export interface ParkingCalls {
	readonly listed: unknown;
	readonly redriven: unknown;
}

export async function parkingCalls(
	app: Flume,
	{
		topic,
		subscription,
	}: { readonly topic: string; readonly subscription: string },
): Promise<ParkingCalls> {
	return {
		listed: await outcomeOf(
			app.parked({ topic, subscription }, { limit: 100 }),
		),
		redriven: await outcomeOf(
			app.redrive({ topic, subscription }, { limit: 100 }),
		),
	};
}
