import { PurgeOpts } from "@nats-io/jetstream";
import { NatsRetentionSweep } from "../../src/nats-retention-sweep";
import { JetStreamInspector } from "./jetstream-inspector";
import { purgesRecorded } from "./purges-recorded";
import { retentionSweepOver } from "./retention-sweep-over";

export function recordingPurges(
	inspector: JetStreamInspector,
	purges: (PurgeOpts | undefined)[],
): NatsRetentionSweep {
	return retentionSweepOver(
		inspector.replacing({ manager: purgesRecorded(inspector.manager, purges) }),
	);
}
