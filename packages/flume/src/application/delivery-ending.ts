import { ParkingSource } from "../domain/dead-letter";
import { HandlerCut } from "./handler-outcome";

export type RetryOutcome = "run-again" | "ended";

export interface DeliveryEnding {
	retry(cause: unknown, delayMs: number): Promise<RetryOutcome>;
	giveUp(source: ParkingSource): Promise<void>;
	release(cut: HandlerCut): Promise<void>;
}
