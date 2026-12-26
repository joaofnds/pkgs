import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { ContractFixture } from "../contract-fixture";

export async function consumerLifetime(
	fixture: ContractFixture,
	{ settled, left }: { readonly settled: number; readonly left: number },
): Promise<void> {
	const finished = fixture.collector<number>();
	const consumer = await fixture.consume(
		"charge",
		async (msg) => {
			if (msg.body[0] === settled) await msg.ack();
			finished.add(msg.body[0]);
		},
		{ leaseMs: MIN_LEASE_MS },
	);

	await fixture.resources.publish(new Uint8Array([settled]));
	await fixture.resources.publish(new Uint8Array([left]));
	await fixture.until(
		`a consumer settles message ${settled} and leaves message ${left}`,
		() => [settled, left].every((message) => finished.items.includes(message)),
	);
	await consumer.stop();
}
