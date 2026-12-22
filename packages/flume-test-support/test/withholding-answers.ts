import { BrokerFactory } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

/** The broker `factory` builds, except that each emit and acknowledgement it takes while `withheld` holds a promise is answered only once that promise resolves, as over a link that stopped carrying replies. */
export function withholdingAnswers(
	factory: BrokerFactory,
	withheld: () => Promise<void> | undefined,
): BrokerFactory {
	return (instance) =>
		tappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				overridingSettlements(message, {
					ack: async () => {
						await message.ack();
						await withheld();
					},
				}),
			publish: async (send) => {
				await send();
				await withheld();
			},
		});
}
