import { Bytes, Codec } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";

/** Reads the key the ledger's default payload carries. */
export function ledgerKeyOf(payload: unknown): string {
	if (
		typeof payload === "object" &&
		payload !== null &&
		"ledgerKey" in payload &&
		typeof payload.ledgerKey === "string"
	)
		return payload.ledgerKey;

	throw new Error("the payload carries no ledger key");
}

/** Reads the key the payload in an envelope's frame carries. */
export function ledgerKeyIn(frame: Bytes, codec: Codec): string {
	return ledgerKeyOf(codec.decode(Envelope.parse(frame).payload));
}
