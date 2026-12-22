/** Resolves once `count` microtasks have run. */
export async function microtasksPassed(count: number): Promise<void> {
	for (let passed = 0; passed < count; passed++) await Promise.resolve();
}
