import { FaultProxy } from "@joaofnds/flume-test-support";
import { FlumeInstance, RunningConsumer } from "@joaofnds/flume/adapter";

import { InspectedServer } from "./inspected-server";

export async function stopAndListWaitingReads({
	server,
	proxy,
	instance,
	consumer,
}: {
	readonly server: InspectedServer;
	readonly proxy: FaultProxy;
	readonly instance: FlumeInstance;
	readonly consumer: RunningConsumer;
}): Promise<readonly number[]> {
	const unblocked = proxy.holdRepliesAfter("UNBLOCK");
	const stopped = consumer.stop();

	await unblocked;

	const waiting = await server.connections.waitingReaderIdsOf(instance.id);

	proxy.resume();
	await stopped;

	return waiting;
}
