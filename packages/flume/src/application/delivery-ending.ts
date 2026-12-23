import { ParkingSource } from "../domain/dead-letter";
import { HandlerCut } from "./handler-outcome";

export interface DeliveryEnding {
	/** Resolves true when this delivery's handler is to run again. */
	retry(cause: unknown, delayMs: number): Promise<boolean>;
	giveUp(source: ParkingSource): Promise<void>;
	release(cut: HandlerCut): Promise<void>;
}
