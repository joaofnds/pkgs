import { Flume } from "../index";

export async function parkedPositions(
	flume: Flume,
	subscription: string,
): Promise<string[]> {
	const parked = await flume.parked(
		{ topic: "orders", subscription },
		{ limit: 100 },
	);
	return parked.map((message) => message.position);
}
