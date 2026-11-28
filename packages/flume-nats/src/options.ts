import {
	DEFAULT_TOPOLOGY_GENERATION,
	DeliveryAdmission,
	InvalidFlumeConfigurationError,
	ManagedReplacementOptions,
	TopologyMismatchError,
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
	readonly admission?: DeliveryAdmission;
	readonly topology?: NatsTopology;
	readonly broadcastGrants?: readonly NatsBroadcastGrant[];
	readonly nats: NodeConnectionOptions;
	readonly generation?: string;
	// Optional constraint on the stable broadcast identity declared by the member.
	readonly instanceId?: string;
	// max handler invocations in flight per consumer; 1 = serial.
	readonly concurrency?: number;
	// how long the server waits for an ack before redelivering, in milliseconds.
	readonly ackWait?: number;
	readonly idleHeartbeat?: number;
	readonly managedReplacement?: ManagedReplacementOptions;
	readonly transport?: TransportOptions;
}

export interface ResolvedNatsOptions {
	readonly nats: NodeConnectionOptions;
	readonly admission: DeliveryAdmission;
	readonly generation: string;
	readonly instanceId?: string;
	readonly concurrency?: number;
	readonly ackWait: number;
	readonly idleHeartbeat: number;
	readonly transport: TransportSettings;
	readonly settlement: TransportSettings["settlement"];
}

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

	const concurrency = options.concurrency;
	if (
		concurrency !== undefined &&
		(!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16)
	) {
		throw new InvalidConcurrencyError(concurrency);
	}

	const { idleHeartbeat = IDLE_HEARTBEAT_MS } = options;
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
	const { ackWait = options.topology?.profile.ackWaitMs ?? 30000 } = options;
	if (!Number.isSafeInteger(ackWait) || ackWait < 15_000 || ackWait > 120_000) {
		throw new InvalidFlumeConfigurationError(
			"nats.ackWait",
			"an integer from 15000 through 120000 ms",
		);
	}

	if (options.topology && options.topology.profile.ackWaitMs !== ackWait)
		throw new TopologyMismatchError(
			"nats.ackWait",
			"the registered topology lease",
		);
	const { admission = DeliveryAdmission.shared } = options;
	if (!(admission instanceof DeliveryAdmission))
		throw new InvalidFlumeConfigurationError(
			"nats.admission",
			"a DeliveryAdmission replica owner",
		);
	const transport = new TransportSettings(options.transport, "nats.transport");
	return {
		admission,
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
