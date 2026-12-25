import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { CallBounds, parseCallBounds } from "./call-bounds";
import { SubscriptionTarget } from "./subscription-target";
import { TopicTarget } from "./topic-target";

export interface DeclareOptions extends CallBounds {
	/** Replaces the settings the server recorded with those in the code. */
	readonly reconcile?: boolean;
	/**
	 * Creates again, empty, what something other than Flume deleted, or a
	 * subscription you retired.
	 */
	readonly recreate?: readonly (TopicTarget | SubscriptionTarget)[];
}

export function parseDeclareOptions({
	signal,
	deadlineMs,
	reconcile = false,
	recreate = [],
	...unsupported
}: DeclareOptions) {
	refuseUnsupportedOptions(unsupported, "declare");

	if (reconcile && recreate.length > 0) {
		throw new InvalidDeclarationError({
			field: "declare.recreate",
			requirement: "a declaration of its own, apart from a reconcile",
		});
	}

	const bounds = parseCallBounds("declare", { signal, deadlineMs });

	return { ...bounds, reconcile, recreate };
}
