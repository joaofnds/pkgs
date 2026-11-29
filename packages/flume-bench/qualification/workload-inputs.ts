import assert from "node:assert/strict";
import type { Deployment } from "../benchmark/bench-topology";

export const workloads = {
	jobs: {
		effects: ["complete"],
		rate: 100,
		burstRate: 250,
		burstMs: 10000,
		backlogMs: 900000,
		sizes: [1024, 4096, 61440],
		small: 85,
		durations: [20, 50, 200],
	},
	events: {
		effects: ["ship", "audit"],
		rate: 200,
		burstRate: 400,
		burstMs: 5000,
		backlogMs: 300000,
		sizes: [512, 4096, 61440],
		small: 90,
		durations: [5, 20, 100],
	},
} as const;
export type Kind = keyof typeof workloads;
export interface ReplicaConfig {
	readonly deployment: Deployment;
	readonly kind: Kind;
	readonly effect: string;
	readonly path: string;
	readonly replica: string;
	readonly seed: number;
}
export type RedisDisconnect =
	"socket-closed" | "connection-reset" | "connection-refused" | "broken-pipe";
export type WorkerReport =
	| { type: "topology-unavailable"; at: number }
	| { type: "ready" | "started" | "stopped" }
	| { type: "pong"; at: number }
	| { type: "commit"; id: number; at: number }
	| { type: "ack"; position: string; at: number; count: number }
	| {
			type: "unconfirmed";
			position: string;
			at: number;
			count: number;
			cause: string;
	  }
	| {
			type: "memory";
			heap: number;
			slots: number;
			bytes: number;
			waiters: number;
	  }
	| {
			type: "failure";
			stage: "delivery" | "worker" | "worker-ended" | "subscription-ended";
			at?: number;
			scope?: "connection" | "subscription";
			redisDisconnect?: RedisDisconnect;
			reason?:
				"exhausted" | "refused" | "missing-topology" | "failed" | "stopped";
			cause: string;
			position?: string;
	  };

// A disconnect can race the connected check. A callback handles the asynchronous
// channel-closed error and leaves the replica in charge of the measurement outcome.
export function sendWorkerReport(
	channel: {
		connected: boolean;
		send?: (
			message: WorkerReport,
			callback: (error: Error | null) => void,
		) => boolean;
	},
	message: WorkerReport,
	lost: () => void,
) {
	if (!channel.connected || !channel.send) {
		lost();
		return;
	}
	try {
		channel.send(message, (error) => {
			if (error) lost();
		});
	} catch {
		lost();
	}
}

// Probe errors may contain connection URLs or payloads. Only fixed type labels leave a replica.
const errorTypes = new Set([
	"Error",
	"TypeError",
	"RangeError",
	"AggregateError",
	"AssertionError",
	"AbortError",
	"TimeoutError",
	"SettlementUnconfirmedError",
	"DeliveryAdmissionError",
	"InvalidDeliveryError",
	"WorkerEndedError",
	"ConsumerBindingError",
	"ConnectionError",
	"ClosedConnectionError",
	"SocketClosedUnexpectedlyError",
	"PermissionViolationError",
	"AuthorizationError",
	"JetStreamApiError",
	"RequestError",
]);
export function failureType(cause: unknown): string {
	const types: string[] = [];
	for (let depth = 0; depth < 3; depth++) {
		const name =
			typeof cause === "object" && cause && "name" in cause
				? cause.name
				: undefined;
		types.push(
			typeof name === "string" && errorTypes.has(name) ? name : "Other",
		);
		if (!(cause instanceof Error) || cause.cause === undefined) break;
		cause = cause.cause;
	}
	return types.join("/");
}
export function nativePosition(id: string) {
	assert.ok(
		/^[0-9]{1,20}(?:-[0-9]{1,20})?$/.test(id),
		"invalid workload native position",
	);
	return id;
}

function permutation(seed: number) {
	const values = Array.from({ length: 100 }, (_, index) => index);
	let state = seed >>> 0;
	for (let i = 99; i > 0; i--) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		const j = state % (i + 1);
		[values[i], values[j]] = [values[j], values[i]];
	}
	return values;
}
// Each block of 100 independently shuffles exact, uncorrelated size and duration buckets.
export class Inputs {
	private block = -1;
	private sizes: number[] = [];
	private durations: number[] = [];
	constructor(
		private readonly kind: Kind,
		private readonly seed: number,
	) {}
	at(id: number) {
		assert.ok(
			Number.isSafeInteger(id) && id >= 1 && id <= 100000,
			"invalid workload ordinal",
		);
		const block = Math.floor((id - 1) / 100),
			at = (id - 1) % 100;
		if (block !== this.block) {
			const seed = (this.seed + Math.imul(block, 2654435761)) >>> 0;
			this.sizes = permutation(seed);
			this.durations = permutation(seed ^ 0xa5d729bf);
			this.block = block;
		}
		const profile = workloads[this.kind];
		const size = this.sizes[at],
			duration = this.durations[at];
		return {
			bytes: profile.sizes[size < profile.small ? 0 : size < 99 ? 1 : 2],
			ms: profile.durations[duration < 90 ? 0 : duration < 99 ? 1 : 2],
		};
	}
}
export function payload(id: number, bytes: number) {
	// A JSON string with the ordinal, padded to exactly the contract's encoded payload length.
	const data = Buffer.alloc(bytes, 120);
	data.write(`"${id}|`);
	data[bytes - 1] = 34;
	return data;
}
