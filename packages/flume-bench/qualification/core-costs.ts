import { Flume, JsonCodec, LoggingProbe, SystemClock } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { bySize } from "./by-size";
import { SilentProbeLogger } from "./silent-probe-logger";
import { awaitedMicros, Spread } from "./timing";

/** Times one event from emit to acknowledgement through flume alone, over a broker that keeps everything in memory. */
export function coreCosts(): Promise<Record<number, Spread>> {
	return bySize(async (size) => {
		const server = new FakeServer();
		const flume = new Flume({
			namespace: "costs",
			broker: server.connect,
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new LoggingProbe(new SilentProbeLogger()),
		});
		const broker = server.broker(flume.instanceId);
		const payload = "x".repeat(size - 2);

		flume.topic("costs");
		flume.on(
			{ topic: "costs", subscription: "worker" },
			{ handle: () => Promise.resolve() },
		);
		await flume.start();
		try {
			return await awaitedMicros({ warmup: 2000, count: 5000 }, async () => {
				await flume.emit("costs", payload);
				await broker.idle();
				server.published.splice(0);
			});
		} finally {
			await flume.stop();
		}
	});
}
