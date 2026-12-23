export function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}
