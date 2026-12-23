import { Broker, SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";

const systemClock = new SystemClock();

export async function cutOff(broker: Broker, proxy: FaultProxy): Promise<void> {
	proxy.refuseNew();
	proxy.sever();

	await pollUntil(
		"the broker reads disconnected",
		() => !broker.connected,
		5_000,
		systemClock,
	);
}
