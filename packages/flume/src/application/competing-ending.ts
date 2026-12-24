import { ParkingSource } from "../domain/dead-letter";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { DeliveryEnding, RetryOutcome } from "./delivery-ending";
import { DeliveryProbe } from "./delivery-probe";
import { DeliverySettlement } from "./delivery-settlement";
import { HandlerCut } from "./handler-outcome";

export class CompetingEnding implements DeliveryEnding {
	constructor(
		private readonly settlement: DeliverySettlement,
		private readonly probe: DeliveryProbe,
	) {}

	async retry(cause: unknown, delayMs: number): Promise<RetryOutcome> {
		await this.settlement.handBack({ cause, stage: "handler" }, delayMs);

		return "ended";
	}

	giveUp(source: ParkingSource): Promise<void> {
		return this.settlement.park(source);
	}

	release(cut: HandlerCut): Promise<void> {
		void this.reportLateSuccess(cut);

		return this.settlement.handBack({ cause: cut.cause, stage: "handler" }, 0);
	}

	private async reportLateSuccess({
		cause,
		handling,
	}: HandlerCut): Promise<void> {
		const { status } = await handling;
		if (status !== "returned") return;

		this.probe.ackFailed(new SettlementUnconfirmedError(cause));
	}
}
