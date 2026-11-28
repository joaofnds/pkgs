export function observeSafely(call: () => unknown): void {
	try {
		const result = call();
		if (result !== undefined) {
			void Promise.resolve(result).catch(() => {});
		}
	} catch {
		// Observer failures must never alter the operation being observed.
	}
}
