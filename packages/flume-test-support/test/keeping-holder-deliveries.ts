import { FailoverControls } from "../src/failover-scenario";
import { TappedBroker } from "../src/tapped-broker";

export function keepingHolderDeliveries(
	controls: FailoverControls,
	ids: string[],
): FailoverControls {
	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);

			if (role === "claimant") return broker;

			return new TappedBroker(broker, {
				delivered: (_sub, message) => {
					ids.push(message.id);
					return message;
				},
			});
		},
	};
}
