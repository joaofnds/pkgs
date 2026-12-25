import { ParkingSource } from "../domain/dead-letter";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { DeliveryEnding, RetryOutcome } from "./delivery-ending";
import { DeliveryProbe } from "./delivery-probe";
import { DeliverySettlement } from "./delivery-settlement";
import { CutAttempt } from "./handler-outcome";

export class CompetingEnding implements DeliveryEnding {
	constructor(
		private readonly settlement: DeliverySettlement,
		private readonly probe: DeliveryProbe,
	) {}

	async retry(delayMs: number): Promise<RetryOutcome> {
		await this.settlement.handBack(delayMs);
		return "ended";
	}

	giveUp(source: ParkingSource): Promise<void> {
		return this.settlement.park(source);
	}

	release(cut: CutAttempt): Promise<void> {
		void this.reportLateSuccess(cut);
		return this.settlement.handBack(0);
	}

	private async reportLateSuccess({
		failure,
		handling,
	}: CutAttempt): Promise<void> {
		const ending = await handling;
		if (ending.status !== "returned") return;

		this.probe.ackFailed(new SettlementUnconfirmedError(failure.cause));
	}
}
