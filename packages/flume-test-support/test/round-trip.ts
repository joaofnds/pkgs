import { EchoClient } from "./echo-client";

export const ROUND_TRIP_BYTES = Buffer.byteLength("barrier");

/** A client connected straight to the upstream gives any byte the proxy forwarded by mistake time to arrive first. */
export async function roundTrip(client: EchoClient): Promise<void> {
	await client.echo("barrier");
}
