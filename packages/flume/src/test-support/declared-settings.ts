import { RecordedSettings } from "../application/recorded-settings";
import { Subscription } from "../index";
import { agedSettings } from "./aged-settings";
import { termsOf } from "./terms-of";

const DAY_MS = 86_400_000;

export function declaredSettings(
	...subs: readonly Subscription[]
): RecordedSettings {
	return {
		terms: termsOf(...subs),
		retentions: new Map(
			subs.map((sub) => [sub.topic.key(), agedSettings(DAY_MS)]),
		),
	};
}
