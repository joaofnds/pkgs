import { Broker } from "@joaofnds/flume/adapter";

import { Collector } from "./collector";
import { RecordedBacklogReads } from "./recorded-backlog-reads";
import { RetentionAlteredBroker } from "./retention-altered-broker";

export class SweepTurns {
	constructor(readonly ended: Collector<string>) {}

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
