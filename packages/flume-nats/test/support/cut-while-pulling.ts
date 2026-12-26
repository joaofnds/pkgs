import { SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";

import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { PositionInspector } from "./position-inspector";

const systemClock = new SystemClock();

export async function cutWhilePulling({
	proxy,
	position,
	probe,
}: {
	readonly proxy: FaultProxy;
	readonly position: PositionInspector;
	readonly probe: RecordingBrokerProbe;
}): Promise<void> {
	await position.untilPulled();
	proxy.sever();

	await pollUntil(
		"the broker reconnects",
		() => probe.connectionEvents.includes("reconnected"),
		10_000,
		systemClock,
	);
}
