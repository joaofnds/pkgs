import { FaultProxy } from "@joaofnds/flume-test-support";

import { FakeApp } from "./fake-app";
import { StreamDriver } from "./stream-driver";

/** Stops the app while it reads, and lets that last read return an event with `payload`. */
export async function stopOnLastRead({
	app,
	proxy,
	received,
	payload,
}: {
	app: FakeApp;
	proxy: FaultProxy;
	received: StreamDriver;
	payload: string;
}) {
	await proxy.stallOn("XREADGROUP");
	const stopped = app.stop();
	await app.untilDraining();
	const id = await received.add({ payload });
	proxy.resume();
	await app.untilAttempted(payload);

	return { id, stopped };
}
