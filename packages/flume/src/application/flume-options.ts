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
import { publishDeadline } from "./publish-deadline";
import { requireTimerDelay } from "./require-timer-delay";
import { PortContract, validatePort } from "./validate-port";

const DEFAULT_STOP_DEADLINE_MS = 30_000;

export interface FlumeOptions {
	readonly namespace: string;
	readonly broker: BrokerFactory;
	readonly codec?: Codec;
	readonly clock?: Clock;
	readonly random?: Random;
	readonly probe?: Probe;
	readonly publishDeadlineMs?: number;
	readonly stopDeadlineMs?: number;
}

const CODEC_PORT: PortContract<Codec> = {
	name: "Codec",
	members: {
		decode: "required",
		encodeInto: "optional",
	},
};

const CLOCK_PORT: PortContract<Clock> = {
	name: "Clock",
	members: {
		now: "required",
		monotonicNow: "required",
		after: "required",
	},
};

const RANDOM_PORT: PortContract<Random> = {
	name: "Random",
	members: {
		fraction: "required",
		id: "required",
		bytes: "required",
	},
};

const PROBE_PORT: PortContract<Probe> = {
	name: "Probe",
	members: {
		published: "required",
		publishFailed: "required",
		handled: "required",
		failed: "required",
		ackFailed: "required",
		parked: "required",
		parkFailed: "required",
		subscriptionEnded: "optional",
		topologyDrift: "optional",
		topologyRereadFailed: "optional",
		readFailed: "optional",
		sweepFailed: "optional",
		gap: "optional",
		parkedExpired: "optional",
		dropped: "optional",
	},
};

export function parseFlumeOptions({
	namespace,
	broker,
	codec = new JsonCodec(),
	clock = new SystemClock(),
	random = new SystemRandom(),
	probe = new LoggingProbe(new ConsoleProbeLogger()),
	publishDeadlineMs,
	stopDeadlineMs = DEFAULT_STOP_DEADLINE_MS,
	...unsupported
}: FlumeOptions): Required<FlumeOptions> {
	refuseUnsupportedOptions(unsupported);

	if (typeof broker !== "function")
		throw new InvalidFlumeConfigurationError({
			field: "broker",
			requirement: "a function that builds the broker for an instance",
		});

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
		stopDeadlineMs,
	};
}
