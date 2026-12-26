export function observeSafely(call: () => unknown): void {
	void Promise.try(call).catch(() => {});
}
