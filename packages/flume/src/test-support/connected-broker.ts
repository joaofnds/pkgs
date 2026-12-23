import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";

export async function connectedBroker(
	server: FakeServer,
	{
		clock,
		id = "0000000000000001",
		random = new FakeRandom(),
	}: {
		readonly clock: FakeClock;
		readonly id?: string;
		readonly random?: FakeRandom;
	},
): Promise<FakeBroker> {
	const broker = server.connect({ id, clock, random });

	await broker.connect(new AbortController().signal);

	return broker;
}
