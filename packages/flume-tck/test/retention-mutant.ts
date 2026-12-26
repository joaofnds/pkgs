import { RetentionSweep } from "@joaofnds/flume/adapter";
import { FakeBroker } from "@joaofnds/flume/testing";

import { RetentionAlteredBroker } from "../src/retention-altered-broker";
import { Decorate } from "./mutant";

export function retentionMutant(
	alter: (sweep: RetentionSweep, healthy: FakeBroker) => RetentionSweep,
): Decorate {
	return (healthy) =>
		new RetentionAlteredBroker(healthy, (sweep) => alter(sweep, healthy));
}
