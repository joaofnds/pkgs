import assert from "node:assert/strict";
import { Envelope, EventId, JsonCodec } from "@joaofnds/flume";

export function jobFrame(job: string, value = job) {
	return Buffer.from(
		new Envelope({
			id: new EventId({ producer: "orders", value }),
			dispatchedAt: new Date(123456789),
			payload: new JsonCodec().encode(job),
		}).toBytes(),
	);
}

export function readJobFrame(payload: Buffer) {
	const job = new JsonCodec().decode(Envelope.parse(payload).payload);
	assert.ok(
		typeof job === "string",
		"expected a job name in the retained envelope",
	);
	return { job, body: payload };
}
