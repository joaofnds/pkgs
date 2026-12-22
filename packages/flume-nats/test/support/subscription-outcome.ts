import { NatsConnection } from "@nats-io/transport-node";

/** "open" once the server took the client's subscription to `subject`, or the error it closed the subscription with. */
export async function subscriptionOutcome(
	client: NatsConnection,
	subject: string,
): Promise<unknown> {
	const subscription = client.subscribe(subject);
	await client.flush();
	return subscription.isClosed() ? await subscription.closed : "open";
}
