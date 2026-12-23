import { NatsConnection } from "@nats-io/transport-node";

export async function flushed(
	connection: Pick<NatsConnection, "flush" | "closed">,
): Promise<void> {
	await Promise.race([connection.flush(), connection.closed()]);
}
