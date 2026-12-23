/** A probe that hears nothing, but for the members given. */
export function probeWith(members) {
	const ignore = () => {};
	return {
		connected: ignore,
		disconnected: ignore,
		reconnected: ignore,
		dialFailed: ignore,
		statusWatchFailed: ignore,
		abandonedConnectionFailed: ignore,
		...members,
	};
}
