import { ParkingSource } from "../domain/dead-letter";
import { CutAttempt } from "./handler-outcome";

export type RetryOutcome = "run-again" | "ended";

export interface DeliveryEnding {
	retry(delayMs: number): Promise<RetryOutcome>;
	giveUp(source: ParkingSource): Promise<void>;
	release(cut: CutAttempt): Promise<void>;
}
