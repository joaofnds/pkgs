export function unreadableMetadata(
	destination: unknown,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		cause: "invalid-envelope",
		messageId: "7",
		destination,
		deliveryCount: 1,
		parkedAt: 42,
		...overrides,
	};
}
