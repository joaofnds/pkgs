import { DeliveryStage } from "../ports/probe";

export interface AttemptFailure {
	readonly stage: DeliveryStage;
	readonly cause: unknown;
	readonly handlerDurationMs?: number;
}
