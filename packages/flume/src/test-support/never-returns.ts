export function neverReturns(): Promise<void> {
	return new Promise(() => {});
}
