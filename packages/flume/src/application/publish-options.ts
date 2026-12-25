import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Random } from "../ports/random";

export interface PublishOptions {
	/**
	 * Pass your own when you may emit the same event again, so its handlers can
	 * tell.
	 */
	readonly id?: string;
}

export function publishId(options: PublishOptions, random: Random): string {
	const { id, ...unsupported } = options;

	refuseUnsupportedOptions(unsupported, "emit");

	if (id !== undefined) return id;

	if ("id" in options) {
		throw new InvalidFlumeConfigurationError({
			field: "emit.id",
			requirement: "the event's id, or left out for Flume to assign one",
		});
	}

	return random.id();
}
