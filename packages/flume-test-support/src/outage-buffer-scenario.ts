import { BrokerFactory, Clock, Flume } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/adapter/testing";

import { outcomeOf, tally } from "./emit-outcomes";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import { SilentProbe } from "./silent-probe";

/** More than the publish window takes, so a silent server also refuses emits. */
export const OUTAGE_EMITS = PUBLISH_WINDOW_MAX_COUNT + 500;

const HANDLED_WITHIN_MS = 15_000;

export interface OutageBufferControls {
	readonly clock: Clock;
	readonly topic: string;
	readonly broker: BrokerFactory;
	/** Resolves once the broker serves again. */
	outage(): Promise<void>;
}

/** Emits through an outage, and resolves with how the emits ended once each event was handled. */
export async function outageBufferScenario({
	clock,
	topic,
	broker,
	outage,
}: OutageBufferControls): Promise<Record<string, number>> {
	const handled = new Set<string>();
	const flume = new Flume({
		namespace: "outage-buffer",
		broker,
		clock,
		probe: new SilentProbe(),
		publishDeadlineMs: 1_000,
		outageBufferMs: 30_000,
	});

	flume.topic(topic);
	flume.on(
		{ topic, subscription: "receipt" },
		{
			handle: async ({ id }) => {
				handled.add(id);
			},
		},
		{ slots: 256 },
	);
	await flume.start();

	return runThenCleanUp(async () => {
		const over = outage();
		const outcomes = await Promise.all(
			Array.from({ length: OUTAGE_EMITS }, (_, order) =>
				outcomeOf(flume.emit(topic, order)),
			),
		);

		await over;
		await pollUntil(
			"each emitted event is handled",
			() => handled.size === OUTAGE_EMITS,
			HANDLED_WITHIN_MS,
			clock,
		);

		return tally(outcomes);
	}, [() => flume.stop()]);
}
