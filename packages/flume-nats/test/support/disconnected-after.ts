import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamInspector } from "./jetstream-inspector";
import { retentionSweepOver } from "./retention-sweep-over";
import { writesRefusedAfter } from "./writes-refused-after";

export function disconnectedAfter(
	writes: number,
	inspector: JetStreamInspector,
): NatsRetentionSweep {
	return retentionSweepOver(
		inspector.replacing({
			client: writesRefusedAfter(inspector.client, writes),
		}),
	);
}
