export function unreadableMetadata(
	destination: unknown,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		cause: "invalid-envelope",
		messageId: "7",
		size: 1,
		destination,
		deliveryCount: 1,
		parkedAt: 42,
		...overrides,
	};
}
