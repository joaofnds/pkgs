import { PositionObservation } from "@joaofnds/flume/adapter";

import { FailoverControls } from "../src/failover-scenario";
import { TappedBroker } from "../src/tapped-broker";
import { FailoverDrill } from "./failover-drill";

export function tappingHolderObservations(
	drill: FailoverDrill,
	observe: (
		read: () => Promise<PositionObservation>,
	) => Promise<PositionObservation>,
): FailoverControls["broker"] {
	return (role) => (instance) =>
		new TappedBroker(drill.controls.broker(role)(instance), {
			delivered: (_sub, message) => message,
			observe: (read) =>
				drill.failedOver && role === "holder" ? observe(read) : read(),
		});
}
