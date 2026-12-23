import { orderIn } from "./order-in";
import { SubscriptionStreams } from "./subscription-streams";

export async function ordersRedriven(
	charge: SubscriptionStreams,
): Promise<unknown[]> {
	const messages = await charge.redrivenMessages();
	return messages.map(({ data }) => orderIn(data)).sort();
}
