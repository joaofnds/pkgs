/** Runs `action` on the call numbered `call` alone. */
export function onCall(
	call: number,
	action: () => Promise<unknown>,
): () => Promise<unknown> {
	let calls = 0;
	return async () => {
		calls += 1;
		if (calls === call) await action();
	};
}
