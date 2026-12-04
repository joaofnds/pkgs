export class SettlementNotBuiltError extends Error {
	constructor(readonly settlement: "hand-back" | "park") {
		super(`the NATS adapter cannot ${settlement} a delivery yet`);
		this.name = "SettlementNotBuiltError";
	}
}
