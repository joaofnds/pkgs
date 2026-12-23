export function nodeSizeSettings({
	entries,
	bytes,
}: {
	readonly entries: string;
	readonly bytes: string;
}): Record<string, string> {
	return {
		"stream-node-max-entries": entries,
		"stream-node-max-bytes": bytes,
	};
}
