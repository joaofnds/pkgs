import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { BrokerFactory } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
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

type Presence = "required" | "optional";

const CODEC_MEMBERS: Record<keyof Codec, Presence> = {
	decode: "required",
	encodeInto: "optional",
};

const CLOCK_MEMBERS: Record<keyof Clock, Presence> = {
	now: "required",
	monotonicNow: "required",
	after: "required",
};

const RANDOM_MEMBERS: Record<keyof Random, Presence> = {
	fraction: "required",
	id: "required",
	bytes: "required",
};

const PROBE_MEMBERS: Record<keyof Probe, Presence> = {
	published: "required",
	publishFailed: "required",
	processed: "required",
	failed: "required",
	ackFailed: "required",
	deadLettered: "required",
	handlerInvoked: "optional",
	retryFallback: "optional",
	settlementFailed: "optional",
	consumerEnded: "optional",
	policyFailed: "optional",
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
	const [option] = Object.keys(unsupported);
	if (option !== undefined)
		throw new InvalidFlumeConfigurationError({
			field: option,
			requirement: "a supported option",
		});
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

function validatePort(
	field: string,
	port: string,
	implementation: unknown,
	members: Record<string, Presence>,
): void {
	if (typeof implementation !== "object" || implementation === null)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an object implementing ${port}`,
		});
	for (const [member, presence] of Object.entries(members)) {
		const value: unknown = Reflect.get(implementation, member);
		if (typeof value === "function") continue;
		if (presence === "optional" && value === undefined) continue;

		throw new InvalidFlumeConfigurationError({
			field: `${field}.${member}`,
			requirement: `a function, since ${port} declares it ${presence}`,
		});
	}
}
