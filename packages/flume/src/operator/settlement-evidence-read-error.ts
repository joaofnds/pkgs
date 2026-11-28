export class SettlementEvidenceReadError extends Error {
	constructor(
		readonly reason: "busy" | "timeout",
		cause?: unknown,
	) {
		super(
			reason === "busy"
				? "A settlement evidence lookup is still outstanding"
				: "Settlement evidence lookup timed out",
			{ cause },
		);
		this.name = "SettlementEvidenceReadError";
	}
}
