import { orderIn } from "@joaofnds/flume-test-support";

import { SubscriptionStreams } from "./subscription-streams";

export async function ordersRedriven(
	charge: SubscriptionStreams,
): Promise<unknown[]> {
	const messages = await charge.redrivenMessages();
	return messages.map(({ data }) => orderIn(data)).sort();
}
