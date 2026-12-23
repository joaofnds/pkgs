import { FailoverControls } from "../src/failover-scenario";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

export function answeringStalledExtensionsFenced(
	controls: FailoverControls,
): FailoverControls {
	const resumed = Promise.withResolvers<void>();
	let stalled = false;

	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);

			if (role === "claimant") return broker;

			return tappedBroker(broker, {
				delivered: (_sub, message) =>
					overridingSettlements(message, {
						extend: async () => {
							if (!stalled) return message.extend();

							await resumed.promise;

							return "fenced";
						},
					}),
			});
		},
		stallHolder: async () => {
			stalled = true;
			await controls.stallHolder();
		},
		resumeHolder: async () => {
			await controls.resumeHolder();
			resumed.resolve();
		},
	};
}
