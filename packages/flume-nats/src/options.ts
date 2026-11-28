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

export interface NatsBrokerOptions {
	readonly nats: NodeConnectionOptions;
	readonly generation?: string;
	// identity of a broadcast group per instance (defaults to a fresh UUID).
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
	readonly instanceId: string;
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

	const generation = options.generation ?? DEFAULT_TOPOLOGY_GENERATION;
	const instanceId = options.instanceId ?? crypto.randomUUID();
	validateAddressPart(generation, "nats.generation");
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
	const ackWait = options.ackWait ?? 5000;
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
