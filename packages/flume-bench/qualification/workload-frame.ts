import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Envelope } from "@joaofnds/flume";
import { type Inputs, payload } from "./workload-inputs";

export function workloadFrame(data: Uint8Array, inputs: Inputs) {
	const envelope = Envelope.parse(data);
	assert.equal(envelope.id.producer, "ingress");
	const id = Number(envelope.id.value);
	assert.ok(
		Number.isSafeInteger(id) && id > 0 && String(id) === envelope.id.value,
	);
	assert.ok(
		payload(id, inputs.at(id).bytes).equals(envelope.payload),
		"noncanonical workload payload",
	);
	return { id, frameSha256: createHash("sha256").update(data).digest("hex") };
}
