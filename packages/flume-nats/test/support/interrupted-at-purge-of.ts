import { SystemClock } from "@joaofnds/flume";
import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamInspector } from "./jetstream-inspector";
import { retentionSweepOver } from "./retention-sweep-over";
import { withStreamCalls } from "./with-stream-calls";

const systemClock = new SystemClock();

export function interruptedAtPurgeOf(
	purged: string,
	{
		inspector,
		interrupt,
	}: {
		readonly inspector: JetStreamInspector;
		readonly interrupt: () => Promise<void>;
	},
): NatsRetentionSweep {
	const { streams } = inspector.manager;

	return retentionSweepOver(
		inspector.replacing({
			manager: withStreamCalls(inspector.manager, {
				purge: async (stream, options) => {
					if (stream === purged) await interrupt();

					return streams.purge(stream, options);
				},
			}),
		}),
		systemClock,
	);
}
