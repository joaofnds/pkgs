import { Envelope } from "@joaofnds/flume/testing";

export function orderIn(envelope: Uint8Array): unknown {
	return JSON.parse(new TextDecoder().decode(Envelope.parse(envelope).payload));
}
