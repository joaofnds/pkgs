export async function whileDown<T>(
	fault: {
		readonly takeDown: () => Promise<unknown>;
		readonly bringBack: () => Promise<unknown>;
	},
	act: () => Promise<T>,
): Promise<T> {
	await fault.takeDown();

	try {
		return await act();
	} finally {
		await fault.bringBack();
	}
}
