import { Broker, SystemClock } from "@joaofnds/flume";
import { FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { AlteredSweep } from "../src/altered-sweep";
import { RetentionAlteredBroker } from "../src/retention-altered-broker";

export async function recordedSweeper(
	server: FakeServer,
	{ id, started }: { readonly id: string; readonly started: string[] },
): Promise<Broker> {
	const broker = server.connect({
		id,
		clock: new SystemClock(),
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
