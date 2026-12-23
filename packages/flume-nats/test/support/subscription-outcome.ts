import { NatsConnection } from "@nats-io/transport-node";

export async function subscriptionOutcome(
	client: NatsConnection,
	subject: string,
): Promise<unknown> {
	const subscription = client.subscribe(subject);

	await client.flush();

	return subscription.isClosed() ? await subscription.closed : "open";
}
