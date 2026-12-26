import { BrokerFactory } from "@joaofnds/flume";

import { withholdingDeliveries } from "./withholding-deliveries";

export function withholdingDeliveriesAfter(
	factory: BrokerFactory,
	limit: { readonly subscription: string; readonly deliveries: number },
): BrokerFactory {
	let attempted = 0;
	return withholdingDeliveries(factory, ({ name }) => {
		if (name !== limit.subscription) return false;

		attempted += 1;

		return attempted > limit.deliveries;
	});
}
