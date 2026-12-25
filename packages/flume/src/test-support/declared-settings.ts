import { Subscription } from "../adapter";
import { GoverningSettings } from "../application/recorded-settings";
import { agedSettings } from "./aged-settings";

const DAY_MS = 86_400_000;

export function declaredSettings({
	leaseMs,
	retry,
}: Subscription): GoverningSettings {
	return {
		terms: { leaseMs, maxAttempts: retry.maxAttempts },
		retention: agedSettings(DAY_MS),
	};
}
