import { nextTurn } from "./next-turn";

export async function settlesWithinATurn(
	work: Promise<unknown>,
): Promise<boolean> {
	let settled = false;
	const settle = () => {
		settled = true;
	};

	work.then(settle, settle);

	await nextTurn();

	return settled;
}
