import { Broker, SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";

export async function cutOff(proxy: FaultProxy, broker: Broker): Promise<void> {
	proxy.refuseNew();
	proxy.sever();
	await pollUntil(
		"the broker reads disconnected",
		() => !broker.connected,
		5_000,
		new SystemClock(),
	);
}
