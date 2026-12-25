import { Bytes, Codec } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/adapter/testing";

export interface LedgerPayload {
	readonly ledgerTopic: string;
	readonly ledgerKey: string;
}

export function readLedgerPayload(frame: Bytes, codec: Codec): LedgerPayload {
	return parseLedgerPayload(codec.decode(Envelope.parse(frame).payload));
}

export function parseLedgerPayload(payload: unknown): LedgerPayload {
	if (
		typeof payload === "object" &&
		payload !== null &&
		"ledgerKey" in payload &&
		typeof payload.ledgerKey === "string" &&
		"ledgerTopic" in payload &&
		typeof payload.ledgerTopic === "string"
	) {
		return { ledgerKey: payload.ledgerKey, ledgerTopic: payload.ledgerTopic };
	}

	throw new Error("the payload carries no ledger key and topic");
}
