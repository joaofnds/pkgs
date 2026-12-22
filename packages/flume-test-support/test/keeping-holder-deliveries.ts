import { FailoverControls } from "../src/failover-scenario";
import { tappedBroker } from "../src/tapped-broker";

/** The controls with the id of each message delivered to the holder kept in `ids`. */
export function keepingHolderDeliveries(
	controls: FailoverControls,
	ids: string[],
): FailoverControls {
	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);
			if (role === "claimant") return broker;

			return tappedBroker(broker, {
				delivered: (_sub, message) => {
					ids.push(message.id);
					return message;
				},
			});
		},
	};
}
