import { Event } from "@joaofnds/flume";
import { Gate } from "../gate";
import { declines } from "./declines";

export function declinesAfter(gate: Gate): (event: Event) => Promise<void> {
	return async ({ deliveryCount }) => {
		if (deliveryCount === 1) await gate.passed;

		await declines();
	};
}
