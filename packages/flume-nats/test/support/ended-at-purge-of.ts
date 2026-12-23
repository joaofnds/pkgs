import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamInspector } from "./jetstream-inspector";
import { retentionSweepOver } from "./retention-sweep-over";
import { withStreamCalls } from "./with-stream-calls";

export function endedAtPurgeOf(
	ended: string,
	{
		inspector,
		period,
	}: {
		readonly inspector: JetStreamInspector;
		readonly period: AbortController;
	},
): NatsRetentionSweep {
	const { streams } = inspector.manager;

	return retentionSweepOver(
		inspector.replacing({
			manager: withStreamCalls(inspector.manager, {
				purge: (stream, options) => {
					if (stream === ended) period.abort();

					return streams.purge(stream, options);
				},
			}),
		}),
	);
}
