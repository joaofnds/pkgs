import { nextTurn } from "./next-turn";

export async function settlesWithinATurn(
	work: Promise<unknown>,
): Promise<boolean> {
	let resolved = false;

	work.then(() => {
		resolved = true;
	});

	await nextTurn();

	return resolved;
}
