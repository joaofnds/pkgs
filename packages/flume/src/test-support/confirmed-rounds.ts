import { FakeBroker } from "../testing/fake-broker";
import { nextTurn } from "./next-turn";

/** How many publishes each round sent, when each round is confirmed as a whole. */
export async function confirmedRounds(
	broker: FakeBroker,
	{ rounds, answered }: { readonly rounds: number; readonly answered: number },
): Promise<number[]> {
	const sizes: number[] = [];
	let confirmed = answered;

	for (let round = 0; round < rounds; round++) {
		const sent = broker.heldPublishes.slice(confirmed);

		sizes.push(sent.length);
		confirmed += sent.length;
		for (const publish of sent) publish.confirm();
		await nextTurn();
	}

	return sizes;
}
