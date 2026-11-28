import {
	DEFAULT_TOPOLOGY_GENERATION,
	InvalidFlumeConfigurationError,
	ManagedReplacementOptions,
	TransportOptions,
	TransportSettings,
	validateAddressPart,
} from "@joaofnds/flume";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { IDLE_HEARTBEAT_MS } from "./consume-options";
import { InvalidConcurrencyError } from "./invalid-concurrency-error";
import { nativeReconnect } from "./native-reconnect";

import { NatsBroadcastGrant } from "./nats-broadcast-grant";
import { NatsTopology } from "./nats-topology";

export interface NatsBrokerOptions {
	readonly topology?: NatsTopology;
	readonly broadcastGrants?: readonly NatsBroadcastGrant[];
	readonly nats: NodeConnectionOptions;
	readonly generation?: string;
	// Optional constraint on the stable broadcast identity declared by the member.
	readonly instanceId?: string;
	// max handler invocations in flight per consumer; 1 = serial.
	readonly concurrency?: number;
	// how long the server waits for an ack before redelivering, in milliseconds.
	// at concurrency 1 a second buffered message's ackWait clock runs while the
	// first is handled, so a handler duration approaching ackWait risks its
	// redelivery.
	readonly ackWait?: number;
	readonly idleHeartbeat?: number;
	readonly managedReplacement?: ManagedReplacementOptions;
	readonly transport?: TransportOptions;
}

export interface ResolvedNatsOptions {
	readonly nats: NodeConnectionOptions;
	readonly generation: string;
	readonly instanceId?: string;
	readonly concurrency: number;
	readonly ackWait: number;
	readonly idleHeartbeat: number;
	readonly transport: TransportSettings;
	readonly settlement: TransportSettings["settlement"];
}

const MAX_ACK_WAIT_MS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000);

export function resolveOptions(
	options: NatsBrokerOptions,
): ResolvedNatsOptions {
	if (options.nats.debug) {
		throw new InvalidFlumeConfigurationError(
			"nats.debug",
			"false to keep credentials out of native wire logs",
		);
	}

	if (options.nats.waitOnFirstConnect) {
		throw new InvalidFlumeConfigurationError(
			"nats.waitOnFirstConnect",
			"false so the initial connection attempt can finish",
		);
	}

	const generation =
		options.generation ??
		options.topology?.manifest.generation ??
		DEFAULT_TOPOLOGY_GENERATION;
	if (options.topology && options.topology.manifest.generation !== generation)
		throw new InvalidFlumeConfigurationError(
			"nats.generation",
			"the registered manifest generation",
		);
	const instanceId = options.instanceId;
	validateAddressPart(generation, "nats.generation");
	if (instanceId !== undefined)
		validateAddressPart(instanceId, "nats.instanceId");

	const concurrency = options.concurrency ?? 10;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new InvalidConcurrencyError(concurrency);
	}

	const idleHeartbeat = options.idleHeartbeat ?? IDLE_HEARTBEAT_MS;
	if (
		!Number.isInteger(idleHeartbeat) ||
		idleHeartbeat < 500 ||
		idleHeartbeat > 30_000
	) {
		throw new InvalidFlumeConfigurationError(
			"nats.idleHeartbeat",
			"an integer from 500 through 30000 ms",
		);
	}
	const ackWait =
		options.ackWait ?? options.topology?.profile.ackWaitMs ?? 30000;
	if (options.topology && options.topology.profile.ackWaitMs !== ackWait)
		throw new InvalidFlumeConfigurationError(
			"nats.ackWait",
			"the registered topology lease",
		);
	if (
		!Number.isSafeInteger(ackWait) ||
		ackWait < 1 ||
		ackWait > MAX_ACK_WAIT_MS
	) {
		throw new InvalidFlumeConfigurationError(
			"nats.ackWait",
			`an integer from 1 through ${MAX_ACK_WAIT_MS} ms`,
		);
	}

	const transport = new TransportSettings(options.transport, "nats.transport");
	return {
		transport,
		settlement: transport.settlement,
		nats: nativeReconnect({ noAsyncTraces: true, ...options.nats }),
		generation,
		instanceId,
		concurrency,
		ackWait,
		idleHeartbeat,
	};
}
