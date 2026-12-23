export function probeWith(members) {
	const ignore = () => {};
	return {
		connected: ignore,
		disconnected: ignore,
		reconnected: ignore,
		dialFailed: ignore,
		...members,
	};
}
