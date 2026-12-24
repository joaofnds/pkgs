import { BrokerFactory, Clock, Flume, Random } from "@joaofnds/flume";
import {
	pollUntil,
	runThenCleanUp,
	SilentProbe,
} from "@joaofnds/flume-test-support";
import { RepeatedEventsError } from "./repeated-events-error";

const EMITS_IN_FLIGHT = 1_000;
const SLOTS = 64;
const BODY_LENGTH = 1_000;

export interface SpeedControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly broker: BrokerFactory;
	readonly topic: string;
	readonly events: number;
	readonly withinMs: number;
}

export interface SpeedReport {
	readonly emitsPerSecond: number;
	readonly handledPerSecond: number;
}

/** Emits as fast as one instance can, then handles what waited with handlers that return at once. */
export async function speed(controls: SpeedControls): Promise<SpeedReport> {
	await handling(controls, () => {}).declare();

	return {
		emitsPerSecond: await emitsPerSecond(controls),
		handledPerSecond: await handledPerSecond(controls),
	};
}

function emitsPerSecond(controls: SpeedControls): Promise<number> {
	const { clock, topic, events } = controls;
	const flume = instance(controls);
	let sent = 0;

	const emitInTurn = async () => {
		while (sent < events) {
			sent += 1;
			await flume.emit(topic, String(sent).padStart(BODY_LENGTH, "0"));
		}
	};

	return runThenCleanUp(async () => {
		await flume.start();

		const startedAtMs = clock.monotonicNow();

		await Promise.all(Array.from({ length: EMITS_IN_FLIGHT }, emitInTurn));

		return perSecond(events, clock.monotonicNow() - startedAtMs);
	}, [() => flume.stop()]);
}

function handledPerSecond(controls: SpeedControls): Promise<number> {
	const { clock, events, withinMs } = controls;
	const handled = new Set<number>();
	const repeated = new Set<number>();
	const flume = handling(controls, (event) => {
		if (handled.has(event)) repeated.add(event);

		handled.add(event);
	});

	return runThenCleanUp(async () => {
		const startedAtMs = clock.monotonicNow();

		await flume.start();
		await pollUntil(
			"every event is handled",
			() => handled.size === events,
			withinMs,
			clock,
		);

		const tookMs = clock.monotonicNow() - startedAtMs;
		if (repeated.size > 0) throw new RepeatedEventsError([...repeated]);

		return perSecond(events, tookMs);
	}, [() => flume.stop()]);
}

function handling(
	controls: SpeedControls,
	handled: (event: number) => void,
): Flume {
	const flume = instance(controls);

	flume.on(
		{ topic: controls.topic, subscription: "worker" },
		{ handle: async ({ payload }) => handled(Number(payload)) },
		{ slots: SLOTS },
	);

	return flume;
}

function instance({ clock, random, broker, topic }: SpeedControls): Flume {
	const flume = new Flume({
		namespace: "speed",
		broker,
		clock,
		random,
		probe: new SilentProbe(),
	});

	flume.topic(topic);

	return flume;
}

function perSecond(events: number, tookMs: number): number {
	return Math.round((events * 1_000) / tookMs);
}
