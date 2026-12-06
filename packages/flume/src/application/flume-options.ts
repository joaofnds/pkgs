import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { BrokerFactory } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { PortMembers, validatePort } from "./validate-port";
import { ConsumerEndPolicy } from "./worker-run";

export interface FlumeOptions {
	readonly namespace: string;
	readonly broker: BrokerFactory;
	readonly codec?: Codec;
	readonly clock?: Clock;
	readonly random?: Random;
	readonly probe?: Probe;
	readonly publishDeadlineMs?: number;
	readonly stopDeadlineMs?: number;
	readonly onConsumerEnded?: ConsumerEndPolicy;
}

const CODEC_MEMBERS: PortMembers<Codec> = {
	decode: "required",
	encodeInto: "optional",
};

const CLOCK_MEMBERS: PortMembers<Clock> = {
	now: "required",
	monotonicNow: "required",
	after: "required",
};

const RANDOM_MEMBERS: PortMembers<Random> = {
	fraction: "required",
	id: "required",
	bytes: "required",
};

const PROBE_MEMBERS: PortMembers<Probe> = {
	published: "required",
	publishFailed: "required",
	processed: "required",
	failed: "required",
	ackFailed: "required",
	parked: "required",
	parkFailed: "required",
	handlerInvoked: "optional",
	settlementFailed: "optional",
	consumerEnded: "optional",
	policyFailed: "optional",
	topologyDrift: "optional",
	topologyRereadFailed: "optional",
	readFailed: "optional",
	sweepFailed: "optional",
	gap: "optional",
	parkedExpired: "optional",
	dropped: "optional",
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
		onConsumerEnded,
		...unsupported
	} = options;
	refuseUnsupportedOptions(unsupported);
	if (typeof broker !== "function")
		throw new InvalidFlumeConfigurationError({
			field: "broker",
			requirement: "a function that builds the broker for an instance",
		});
	if (codec !== undefined) validatePort("codec", "Codec", codec, CODEC_MEMBERS);
	if (clock !== undefined) validatePort("clock", "Clock", clock, CLOCK_MEMBERS);
	if (random !== undefined)
		validatePort("random", "Random", random, RANDOM_MEMBERS);
	if (probe !== undefined) validatePort("probe", "Probe", probe, PROBE_MEMBERS);
	if (onConsumerEnded !== undefined && typeof onConsumerEnded !== "function")
		throw new InvalidFlumeConfigurationError({
			field: "onConsumerEnded",
			requirement: "a function that picks how an ended consumer is handled",
		});
}
