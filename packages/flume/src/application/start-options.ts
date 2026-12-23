import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { DeclarationMode } from "./declaration-mode";
import { requireTimerDelay } from "./require-timer-delay";

const DEFAULT_START_DEADLINE_MS = 30_000;

export interface StartOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
	readonly declare?: DeclarationMode;
}

export function parseStartOptions({
	signal,
	deadlineMs = DEFAULT_START_DEADLINE_MS,
	declare = "create",
	...unsupported
}: StartOptions) {
	refuseUnsupportedOptions(unsupported, "start");
	requireTimerDelay("start.deadlineMs", deadlineMs);
	requireDeclarationMode(declare);

	return { signal, deadlineMs, declare };
}

function requireDeclarationMode(mode: DeclarationMode): void {
	if (mode !== "create" && mode !== "verify")
		throw new InvalidFlumeConfigurationError({
			field: "start.declare",
			requirement: "create or verify",
		});
}
