import {
	Flume,
	ParkingRejectedReason,
	SubscriptionTarget,
} from "@joaofnds/flume";
import { EVERY_PARKED } from "../every-parked";
import { outcomeOf } from "./outcome-of";

export interface ParkingCalls {
	readonly listed: unknown;
	readonly redriven: unknown;
}

export async function parkingCalls(
	app: Flume,
	target: SubscriptionTarget,
): Promise<ParkingCalls> {
	return {
		listed: await outcomeOf(app.parked(target, EVERY_PARKED)),
		redriven: await outcomeOf(app.redrive(target, EVERY_PARKED)),
	};
}

export function refusedAs(reason: ParkingRejectedReason): ParkingCalls {
	const refusal = `ParkingRejectedError: ${reason}`;

	return { listed: refusal, redriven: refusal };
}
