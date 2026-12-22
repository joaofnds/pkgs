import { FailoverControls } from "../src/failover-scenario";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

/** The controls with each extension the holder asks for while stalled answered "fenced" once it resumes, as a primary that took the delivery over answers a command the stall held. */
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
