import { createHash } from "node:crypto";
import { redisDeliveryFields } from "./redis-delivery-fields";
import type { ParkingSource } from "./redis-parking-native";
import type { RedisTopologyClient } from "./redis-registration";
export function parkingSourceHash(
	source: Pick<ParkingSource, "body" | "format" | "replayId">,
) {
	return createHash("sha256")
		.update(JSON.stringify([source.format ?? null, source.replayId ?? null]))
		.update(source.body)
		.digest("hex");
}
export async function retainedParkingSource(
	client: RedisTopologyClient,
	{
		stream,
		route,
		id,
		sourceHash,
	}: {
		stream: string;
		route: ParkingSource["route"];
		id: string;
		sourceHash: string;
	},
) {
	const matches = await client.sendCommand([
		"XRANGE",
		stream,
		id,
		id,
		"COUNT",
		"1",
	]);
	if (
		!Array.isArray(matches) ||
		matches.length !== 1 ||
		String(matches[0][0]) !== id ||
		!Array.isArray(matches[0][1]) ||
		!matches[0][1].every(Buffer.isBuffer)
	)
		return;
	const raw = redisDeliveryFields(matches[0][1], route);
	if (
		!raw ||
		parkingSourceHash({
			body: raw.body,
			format: raw.invalidFrame?.format,
			replayId: raw.replayId,
		}) !== sourceHash
	)
		return;
	return raw;
}
