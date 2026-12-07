import { Broker } from "@joaofnds/flume";
import { Collector } from "./collector";
import { RecordedBacklogReads } from "./recorded-backlog-reads";
import { RetentionAlteredBroker } from "./retention-altered-broker";

/**
 * Records the topic of each sweep turn one instance ends. Every turn ends
 * by reading its topic's backlog, whether it swept anything or left the
 * topic whole, and a loss record is the only other read, so in a case that
 * loses nothing the second turn it sees end began after the first ended.
 */
export class SweepTurns {
	constructor(readonly ended: Collector<string>) {}

	/** How many turns of `topic` have ended. */
	of(topic: string): number {
		return this.ended.items.filter((ended) => ended === topic).length;
	}

	broker(inner: Broker): Broker {
		return new RetentionAlteredBroker(
			inner,
			(retention) =>
				new RecordedBacklogReads(retention, (topic) =>
					this.ended.add(topic.name),
				),
		);
	}
}
