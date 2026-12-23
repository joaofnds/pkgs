import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { requireTimerDelay } from "./require-timer-delay";

const DEFAULT_DECLARE_DEADLINE_MS = 30_000;

export interface RecreateTarget {
	readonly topic: string;
	readonly subscription?: string;
}

export interface DeclareOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
	readonly reconcile?: boolean;
	readonly recreate?: readonly RecreateTarget[];
}

export function parseDeclareOptions({
	signal,
	deadlineMs = DEFAULT_DECLARE_DEADLINE_MS,
	reconcile = false,
	recreate = [],
	...unsupported
}: DeclareOptions) {
	refuseUnsupportedOptions(unsupported, "declare");
	requireTimerDelay("declare.deadlineMs", deadlineMs);

	if (reconcile && recreate.length > 0)
		throw new InvalidDeclarationError({
			field: "recreate",
			requirement: "a declaration of its own, apart from a reconcile",
		});

	return { signal, deadlineMs, reconcile, recreate };
}
