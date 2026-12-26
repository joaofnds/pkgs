import { Clock } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";
import { FakeRandom, FakeServer } from "@joaofnds/flume/testing";

import { AlteredSweep } from "../src/altered-sweep";
import { RetentionAlteredBroker } from "../src/retention-altered-broker";

export async function recordedSweeper(
	server: FakeServer,
	{
		id,
		clock,
		started,
	}: {
		readonly id: string;
		readonly clock: Clock;
		readonly started: string[];
	},
): Promise<Broker> {
	const broker = server.connect({
		id,
		clock,
		random: new FakeRandom(),
	});

	await broker.connect(new AbortController().signal);

	return new RetentionAlteredBroker(
		broker,
		(retention) =>
			new AlteredSweep(retention, (wrapped, sweep) => {
				started.push(id);
				return wrapped.sweep(sweep);
			}),
	);
}
