import { EchoClient } from "./echo-client";

export const ROUND_TRIP_BYTES = Buffer.byteLength("barrier");

export async function roundTrip(client: EchoClient): Promise<void> {
	await client.echo("barrier");
}
