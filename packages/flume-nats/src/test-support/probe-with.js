export function probeWith(members) {
	const ignore = () => {};
	return {
		connected: ignore,
		disconnected: ignore,
		reconnected: ignore,
		dialFailed: ignore,
		authenticatorFailed: ignore,
		statusWatchFailed: ignore,
		abandonedConnectionFailed: ignore,
		...members,
	};
}
