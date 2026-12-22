import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { pollUntil } from "../src/poll-until";

/** Removes the instance's broadcast position as soon as it creates one, as a broker removing a live instance's position would. */
export async function removeOnceCreated(
	server: FakeServer,
	clock: FakeClock,
	{ topic, instanceId }: { readonly topic: Topic; readonly instanceId: string },
): Promise<void> {
	const created = () =>
		server
			.instancePositions(topic, 0)
			.filter((position) => position.instanceId === instanceId);

	await pollUntil(
		"the instance creates its broadcast position",
		() => created().length > 0,
		5_000,
		clock,
	);

	for (const { subscription } of created())
		server.deleteInstancePosition({ subscription, instanceId });
}
