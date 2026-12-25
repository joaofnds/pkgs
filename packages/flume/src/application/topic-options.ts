import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Retention } from "../domain/retention";

/**
 * The server records these when the topic is created. A later change applies
 * after `declare({ reconcile: true })`, except to the strategy of the
 * retention, which never changes.
 */
export interface TopicOptions {
	/**
	 * When events leave the server. By default once every subscription has handled
	 * them, or after 7 days.
	 */
	readonly retention?: Retention;
	/**
	 * How long a repeated id is dropped, on a broker built with `deduplication`. 2
	 * minutes by default, or the age of the topic when that is shorter.
	 */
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
