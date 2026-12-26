import { SystemClock } from "../clock/system-clock";
import { JsonCodec } from "../codec/json-codec";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { validateName } from "../domain/name";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { BrokerFactory } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { ConsoleProbeLogger } from "../probe/console-probe-logger";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import { outageBufferHold } from "./outage-buffer-hold";
import { publishDeadline } from "./publish-deadline";
import { requireTimerDelay } from "./require-timer-delay";
import { PortContract, validatePort } from "./validate-port";

const DEFAULT_STOP_DEADLINE_MS = 30_000;

export interface FlumeOptions {
	/** The name of this service, the same in each of its instances. */
	readonly namespace: string;
	/** What an adapter makes, such as `redisBroker({ url })`. */
	readonly broker: BrokerFactory;
	/** JSON by default. */
	readonly codec?: Codec;
	/** The machine's time by default. A test can pass a `FakeClock`. */
	readonly clock?: Clock;
	/** Makes event ids and spreads out retries. A test can pass a `FakeRandom`. */
	readonly random?: Random;
	/** Hears what Flume does. By default it logs what goes wrong to the console. */
	readonly probe?: Probe;
	/**
	 * How long an emit waits to hear that its event is stored. With
	 * `outageBufferMs` set, this is how long each attempt waits. 5 seconds by
	 * default.
	 */
	readonly publishDeadlineMs?: number;
	/**
	 * How long an event that an outage keeps from being stored stays in memory and
	 * is sent again, while its emit waits. It is lost if the process ends. Off by
	 * default.
	 */
	readonly outageBufferMs?: number;
	/**
	 * Covers the running handlers and what the outage buffer holds too. 30 seconds
	 * by default.
	 */
	readonly stopDeadlineMs?: number;
}

const CODEC_PORT: PortContract<Codec> = {
	name: "Codec",
	members: {
		decode: "function",
		encodeInto: "function",
	},
};

const CLOCK_PORT: PortContract<Clock> = {
	name: "Clock",
	members: {
		now: "function",
		monotonicNow: "function",
		after: "function",
		turnEnd: "function",
	},
};

const RANDOM_PORT: PortContract<Random> = {
	name: "Random",
	members: {
		fraction: "function",
		id: "function",
		bytes: "function",
	},
};

const PROBE_PORT: PortContract<Probe> = {
	name: "Probe",
	members: {
		published: "function",
		publishFailed: "function",
		handled: "function",
		failed: "function",
		ackFailed: "function",
		handBackFailed: "function",
		leaseExtensionFailed: "function",
		parked: "function",
		parkFailed: "function",
		subscriptionWaiting: "function",
		subscriptionEnded: "function",
		topologyDrift: "function",
		topologyRereadFailed: "function",
		readFailed: "function",
		sweepFailed: "function",
		gap: "function",
		parkedExpired: "function",
		dropped: "function",
	},
};

export function parseFlumeOptions({
	namespace,
	broker,
	codec = new JsonCodec(),
	clock = new SystemClock(),
	random = new SystemRandom(),
	probe = new LoggingProbe(new ConsoleProbeLogger(console, clock)),
	publishDeadlineMs,
	outageBufferMs,
	stopDeadlineMs = DEFAULT_STOP_DEADLINE_MS,
	...unsupported
}: FlumeOptions): Required<FlumeOptions> {
	refuseUnsupportedOptions(unsupported);

	if (typeof broker !== "function") {
		throw new InvalidFlumeConfigurationError({
			field: "broker",
			requirement: "what an adapter makes, such as redisBroker({ url })",
		});
	}

	validatePort("codec", codec, CODEC_PORT);
	validatePort("clock", clock, CLOCK_PORT);
	validatePort("random", random, RANDOM_PORT);
	validatePort("probe", probe, PROBE_PORT);
	validateName(namespace, "namespace");
	requireTimerDelay("stopDeadlineMs", stopDeadlineMs);

	return {
		namespace,
		broker,
		codec,
		clock,
		random,
		probe,
		publishDeadlineMs: publishDeadline(publishDeadlineMs),
		outageBufferMs: outageBufferHold(outageBufferMs),
		stopDeadlineMs,
	};
}
