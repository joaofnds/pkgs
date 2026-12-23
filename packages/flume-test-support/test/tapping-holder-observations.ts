import { PositionObservation } from "@joaofnds/flume";
import { FailoverControls } from "../src/failover-scenario";
import { tappedBroker } from "../src/tapped-broker";
import { FailoverDrill } from "./failover-drill";

/** Passes each observation of positions the holder makes once the failover is over through `observe`. */
export function tappingHolderObservations(
	drill: FailoverDrill,
	observe: (
		read: () => Promise<PositionObservation>,
	) => Promise<PositionObservation>,
): FailoverControls["broker"] {
	return (role) => (instance) =>
		tappedBroker(drill.controls.broker(role)(instance), {
			delivered: (_sub, message) => message,
			observe: (read) =>
				drill.failedOver && role === "holder" ? observe(read) : read(),
		});
}
