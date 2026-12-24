import { BrokerFactory, Clock, Flume, Random } from "@joaofnds/flume";
import {
	pollUntil,
	runThenCleanUp,
	SilentProbe,
} from "@joaofnds/flume-test-support";

const EMITS_IN_FLIGHT = 1_000;
const SLOTS = 64;
const BODY = "x".repeat(1_000);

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
			await flume.emit(topic, BODY);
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
	let handled = 0;
	const flume = handling(controls, () => {
		handled += 1;
	});

	return runThenCleanUp(async () => {
		const startedAtMs = clock.monotonicNow();

		await flume.start();
		await pollUntil(
			"every event is handled",
			() => handled >= events,
			withinMs,
			clock,
		);

		return perSecond(events, clock.monotonicNow() - startedAtMs);
	}, [() => flume.stop()]);
}

function handling(controls: SpeedControls, handled: () => void): Flume {
	const flume = instance(controls);

	flume.on(
		{ topic: controls.topic, subscription: "worker" },
		{ handle: async () => handled() },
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
