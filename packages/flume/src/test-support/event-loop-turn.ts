import { SystemClock } from "../clock/system-clock";

export function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();

	new SystemClock().after(0, () => turn.resolve());

	return turn.promise;
}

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
