import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Retention } from "../domain/retention";

export interface TopicOptions {
	readonly retention?: Retention;
	readonly deduplicationWindowMs?: number;
}

export function parseTopicOptions({
	retention = Retention.DEFAULT,
	deduplicationWindowMs,
	...unsupported
}: TopicOptions) {
	refuseUnsupportedOptions(unsupported, "topic", InvalidDeclarationError);

	return { retention, deduplicationWindowMs };
}
