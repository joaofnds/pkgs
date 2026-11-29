import {
	parkingRecordKey,
	parkingStartSlot,
} from "../../src/redis-parking-keys";
import { parkingSlots } from "../../src/redis-parking-native";
import type { BrokerHarness } from "./harness";

export async function parkingOccupants(h: BrokerHarness, state: string) {
	const count = Number(await h.maint.hGet(state, "maxPending"));
	return parkingSlots(h.maint, {
		state,
		revision: h.registration.revision,
		limit: count,
	});
}

export async function observedSlot(
	h: BrokerHarness,
	state: string,
	operation: string,
) {
	const slot = (await parkingOccupants(h, state)).indexOf(operation);
	if (slot < 0) throw new Error("Source has no registered parking slot");
	return { slot, key: parkingRecordKey(state, slot) };
}

export async function slotsHolding(
	h: BrokerHarness,
	state: string,
	operation: string,
) {
	const occupants = await parkingOccupants(h, state);
	return occupants.flatMap((occupant, slot) =>
		occupant === operation ? [slot] : [],
	);
}

export function consumerStartingElsewhere(start: {
	consumer: string;
	operation: string;
	limit: number;
}) {
	const taken = parkingStartSlot(start);
	for (let n = 0; ; n++) {
		const peer = `peer-${n}`;
		if (parkingStartSlot({ ...start, consumer: peer }) !== taken) return peer;
	}
}
