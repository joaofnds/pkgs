import { BrokerFactory } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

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
