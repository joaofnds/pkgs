import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { CallBounds, parseCallBounds } from "./call-bounds";

export interface RetireOptions extends CallBounds {}

export function parseRetireOptions({
	signal,
	deadlineMs,
	...unsupported
}: RetireOptions) {
	refuseUnsupportedOptions(unsupported, "retire");

	return parseCallBounds("retire", { signal, deadlineMs });
}
