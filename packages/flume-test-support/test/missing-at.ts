import { LostEventsError } from "../src/lost-events-error";
import { anError } from "./an-error";

export function missingAt(label: string, keys: string[]): LostEventsError {
	return anError(LostEventsError, { missing: new Map([[label, keys]]) });
}
