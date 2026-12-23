import { CausedError } from "./caused-error";

export class SettlementUnconfirmedError extends CausedError {
	constructor(cause?: unknown) {
		super("The broker did not confirm settlement of this entry", cause);
		this.name = "SettlementUnconfirmedError";
	}
}
