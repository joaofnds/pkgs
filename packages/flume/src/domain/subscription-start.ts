export type SubscriptionStart = "new" | "retained";

export function isSubscriptionStart(
	value: unknown,
): value is SubscriptionStart {
	return value === "new" || value === "retained";
}
