import { refusalOf } from "./refusal-of";

export function outcomeOf(call: Promise<unknown>): Promise<unknown> {
	return call.then(() => "resolved", refusalOf);
}
