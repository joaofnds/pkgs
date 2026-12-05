export class SettlementNotBuiltError extends Error {
	constructor(readonly settlement: "park") {
		super(`the NATS adapter cannot ${settlement} a delivery yet`);
		this.name = "SettlementNotBuiltError";
	}
}
