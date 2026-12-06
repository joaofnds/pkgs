import {
	InvalidFlumeConfigurationError,
	PortMembers,
	refuseUnsupportedOptions,
	validatePort,
} from "@joaofnds/flume";
import { RedisClient } from "redis";
import { BrokerProbe } from "./broker-probe";

export interface RedisBrokerOptions {
	readonly url: string;
	readonly probe?: BrokerProbe;
}

const PROBE_MEMBERS: PortMembers<BrokerProbe> = {
	connected: "required",
	disconnected: "required",
	reconnected: "required",
	connectionAbandoned: "required",
	reclaimed: "required",
	reclaimFailed: "required",
	healthCheckFailed: "required",
	consumerStalled: "required",
	consumerStopped: "required",
	parkingIncident: "optional",
	policyFailed: "optional",
	nodeSizeUnknown: "optional",
	deliveryIssue: "optional",
	deliveryGap: "optional",
};

export function validateRedisBrokerOptions(options: RedisBrokerOptions): void {
	const { url, probe, ...unsupported } = options;
	refuseUnsupportedOptions(unsupported);
	if (!isRedisUrl(url))
		throw new InvalidFlumeConfigurationError({
			field: "url",
			requirement: "a redis:, rediss: or unix: URL",
		});
	if (probe !== undefined)
		validatePort("probe", "BrokerProbe", probe, PROBE_MEMBERS);
}

function isRedisUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;

	try {
		RedisClient.parseURL(url);
		return true;
	} catch {
		return false;
	}
}
