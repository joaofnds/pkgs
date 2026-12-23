export function probeWith(members) {
	const ignore = () => {};
	return {
		connected: ignore,
		disconnected: ignore,
		reconnected: ignore,
		dialFailed: ignore,
		nodeSizeUnknown: ignore,
		confirmUnreachable: ignore,
		memoryUnbounded: ignore,
		memoryUnknown: ignore,
		...members,
	};
}
