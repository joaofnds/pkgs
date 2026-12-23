export function unreadableMetadata(
	destination: unknown,
	overrides: Record<string, unknown> = {},
): unknown {
	return {
		cause: "invalid-envelope",
		brokerId: "7",
		destination,
		deliveryCount: 1,
		parkedAt: 42,
		...overrides,
	};
}
