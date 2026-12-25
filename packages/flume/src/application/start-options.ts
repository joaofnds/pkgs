import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { CallBounds, parseCallBounds } from "./call-bounds";
import { DeclarationMode } from "./declaration-mode";

export interface StartOptions extends CallBounds {
	readonly declare?: DeclarationMode;
}

export function parseStartOptions({
	signal,
	deadlineMs,
	declare = "create",
	...unsupported
}: StartOptions) {
	refuseUnsupportedOptions(unsupported, "start");
	requireDeclarationMode(declare);

	const bounds = parseCallBounds("start", { signal, deadlineMs });

	return { ...bounds, declare };
}

function requireDeclarationMode(mode: DeclarationMode): void {
	if (mode !== "create" && mode !== "verify") {
		throw new InvalidFlumeConfigurationError({
			field: "start.declare",
			requirement: "create or verify",
		});
	}
}
