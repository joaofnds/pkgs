import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export function refuseUnsupportedOptions(
	unsupported: object,
	scope?: string,
	Refusal: typeof InvalidFlumeConfigurationError = InvalidFlumeConfigurationError,
): void {
	const [option] = Object.keys(unsupported);
	if (option === undefined) return;

	throw new Refusal({
		field: scope === undefined ? option : `${scope}.${option}`,
		requirement: "left out, since Flume has no such option",
	});
}
