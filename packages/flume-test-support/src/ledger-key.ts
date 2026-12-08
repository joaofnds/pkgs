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
