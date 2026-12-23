import { Flume } from "../index";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { AbortAwaitingHandler } from "./abort-awaiting-handler";

export async function stopWhileHandling(
	server: FakeServer,
	clock: FakeClock,
	stopDeadlineMs: number,
): Promise<{
	readonly signal: AbortSignal;
	readonly stopping: Promise<void>;
}> {
	const handler = new AbortAwaitingHandler();
	const flume = new Flume({
		namespace: "billing",
		broker: server.connect,
		clock,
		probe: new FakeProbe(),
		stopDeadlineMs,
	});

	flume.topic("orders");
	flume.on({ topic: "orders", subscription: "charge" }, handler);
	await flume.start();
	await flume.emit("orders", "one");

	const signal = await handler.signalOfRun(1);

	return { signal, stopping: flume.stop() };
}
