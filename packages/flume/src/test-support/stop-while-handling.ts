import { AbortAwaitingHandler } from "./abort-awaiting-handler";
import { Deployment } from "./deployment";

export async function stopWhileHandling(
	deployment: Deployment,
	stopDeadlineMs: number,
): Promise<{
	readonly signal: AbortSignal;
	readonly stopping: Promise<void>;
}> {
	const handler = new AbortAwaitingHandler();
	const flume = await deployment.started(
		(instance) => {
			instance.topic("orders");
			instance.on({ topic: "orders", subscription: "charge" }, handler);
		},
		{ stopDeadlineMs },
	);

	await flume.emit("orders", "one");

	const signal = await handler.signalOfRun(1);

	return { signal, stopping: flume.stop() };
}
