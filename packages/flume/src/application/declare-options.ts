import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { CallBounds, parseCallBounds } from "./call-bounds";
import { SubscriptionTarget } from "./subscription-target";
import { TopicTarget } from "./topic-target";

export interface DeclareOptions extends CallBounds {
	readonly reconcile?: boolean;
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
