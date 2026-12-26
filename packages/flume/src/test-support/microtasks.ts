export async function microtasks(count: number): Promise<void> {
	for (let passed = 0; passed < count; passed++) await undefined;
}
