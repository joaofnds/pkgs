import { nextTurn } from "./next-turn";

export async function settlesWithinATurn(
	work: Promise<unknown>,
): Promise<boolean> {
	let settled = false;

	work.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);

	await nextTurn();

	return settled;
}
