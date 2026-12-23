import { NatsConnection } from "@nats-io/transport-node";

/**
 * Resolves once the server has read everything sent before the call, or the
 * connection has closed, which leaves a flush the driver still waits on
 * unsettled. Rejects when the client dials again, since it then discards
 * what it had not sent.
 */
export async function flushed(
	connection: Pick<NatsConnection, "flush" | "closed">,
): Promise<void> {
	await Promise.race([connection.flush(), connection.closed()]);
}
