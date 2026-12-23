import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { BrokerFactory } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { PortContract, validatePort } from "./validate-port";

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

export function validateFlumeOptions(options: FlumeOptions): void {
	const {
		namespace,
		broker,
		codec,
		clock,
		random,
		probe,
		publishDeadlineMs,
		stopDeadlineMs,
		...unsupported
	} = options;

	refuseUnsupportedOptions(unsupported);
	if (typeof broker !== "function")
		throw new InvalidFlumeConfigurationError({
			field: "broker",
			requirement: "a function that builds the broker for an instance",
		});

	if (codec !== undefined) validatePort("codec", codec, CODEC_PORT);
	if (clock !== undefined) validatePort("clock", clock, CLOCK_PORT);
	if (random !== undefined) validatePort("random", random, RANDOM_PORT);
	if (probe !== undefined) validatePort("probe", probe, PROBE_PORT);
}
