import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { faults } from "../packages/flume-bench/qualification/fault-suites.ts";
import {
	verifyWorkloadFailovers,
	type WorkloadFailoverEvidence,
} from "./flume-release-failover.ts";
import {
	verifyWorkloadSamples,
	verifyWorkloadStart,
	type WorkloadSample,
} from "./flume-release-workload.ts";

export type Archive = { name: string; version: string; digest: string };
export const nodeTuples = ["24.22.3", "26.13.1"];
export { faults };

export function matrix() {
	return nodeTuples.flatMap((node) => [
		`${node} packed-quickstart`,
		`${node} packed-faults`,
		...["steady", "burst", "backlog"].flatMap((scenario) =>
			["redis", "nats"].flatMap((backend) =>
				["jobs", "events"].map((kind) =>
					[node, scenario, backend, kind].join(" "),
				),
			),
		),
	]);
}

export function selectedGates(requested: readonly string[]) {
	const gates = matrix();
	const unknown = requested.filter((gate) => !gates.includes(gate));
	if (unknown.length > 0)
		assert.fail(`unknown qualification gates: ${unknown.join(", ")}`);

	if (requested.length === 0) return gates;
	return gates.filter((gate) => requested.includes(gate));
}

interface ParkingReplayEvidence {
	brokerVersion: string;
	replicas: number;
	target: string;
	sibling: string;
	requestId: string;
	replayId: string;
	eventId: string;
	episode: string;
	bodyHash: string;
	sourceRemoval: string;
	originalLivePosition: string;
	originalLiveAtMs: number;
	originalParkingPosition: string;
	originalParkingAtMs: number;
	attempts: number;
	wireRepliesLost: number;
	killedRelay: number;
	scopeWriteRefusals: number;
	positions: string[];
	storedAtMs: number[];
	siblingLivePositions: number;
	siblingReplayPositions: number;
	logicalEffects: number;
	comparisonWindowMs: number;
	nativeDuplicateWindowMs: number | null;
	withinWindowMs: number;
	afterWindowMs: number;
}
function verifyParkingReplay(node: string, rows: Observation[]) {
	for (const adapter of ["redis", "nats"]) {
		const observations = rows.filter(
			(r) =>
				r.type === "parking-replay" && r.adapter === adapter && r.node === node,
		);
		assert.equal(
			observations.length,
			1,
			"missing or duplicated packed parking replay observation",
		);
		const row = observations[0],
			redis = adapter === "redis";
		assert.equal(row.brokerVersion, redis ? "8.10.3" : "2.15.3");
		assert.equal(row.replicas, redis ? 2 : 3);
		const destination = (name: string) =>
			JSON.stringify([
				"parking",
				"orders.placed",
				null,
				name,
				"competing",
				null,
			]);
		assert.equal(row.target, destination("ship"));
		assert.equal(row.sibling, destination("audit"));
		assert.ok(row.episode && row.requestId);
		assert.equal(
			row.replayId,
			createHash("sha256")
				.update(JSON.stringify([row.episode, row.target, row.requestId]))
				.digest("hex"),
		);
		assert.equal(row.eventId, JSON.stringify(["checkout", "17"]));
		assert.match(row.bodyHash ?? "", /^[a-f0-9]{64}$/);
		assert.equal(row.scopeWriteRefusals, 2);
		assert.equal(row.sourceRemoval, redis ? "native-xdel" : "native-ttl");
		assert.equal(row.attempts, 3);
		assert.equal(row.wireRepliesLost, 2);
		assert.equal(row.killedRelay, 1);
		const positions = row.positions;
		assert.ok(
			Array.isArray(positions) &&
				positions.length === 3 &&
				new Set(positions).size === 3,
		);
		if (redis)
			assert.ok(
				positions.every((p) => typeof p === "string" && /^\d+-\d+$/.test(p)),
			);
		else assert.deepEqual(positions, ["1", "2", "3"]);
		const times = row.storedAtMs;
		assert.ok(
			times?.length === 3 &&
				times.every((t) => Number.isSafeInteger(t) && t > 0),
		);
		if (redis)
			assert.deepEqual(
				positions.map((p) => Number(p.split("-")[0])),
				times,
			);
		const live = row.originalLiveAtMs,
			parked = row.originalParkingAtMs;
		assert.ok(
			typeof live === "number" &&
				Number.isSafeInteger(live) &&
				live > 0 &&
				typeof parked === "number" &&
				Number.isSafeInteger(parked),
		);
		assert.ok(
			live <= parked && parked <= times[0],
			"missing original live-to-parking placement",
		);
		if (redis) {
			for (const [position, at] of [
				[row.originalLivePosition, live],
				[row.originalParkingPosition, parked],
			] as const) {
				assert.match(position ?? "", /^\d+-\d+$/);
				assert.equal(Number(position?.split("-")[0]), at);
			}
		} else {
			assert.equal(row.originalLivePosition, "1");
			assert.equal(row.originalParkingPosition, "1");
		}
		assert.ok(
			times[1] - live < 4000 && times[2] - live >= 4000,
			"replay must cross the original native publication window",
		);
		assert.equal(times[1] - times[0], row.withinWindowMs);
		assert.equal(times[2] - times[1], row.afterWindowMs);
		assert.equal(row.siblingLivePositions, 1);
		assert.equal(row.siblingReplayPositions, 0);
		assert.equal(row.logicalEffects, 1);
		assert.equal(row.comparisonWindowMs, 4000);
		assert.equal(row.nativeDuplicateWindowMs, redis ? null : 4000);
		assert.ok(
			typeof row.withinWindowMs === "number" &&
				row.withinWindowMs >= 0 &&
				row.withinWindowMs < row.comparisonWindowMs,
		);
		assert.ok(
			typeof row.afterWindowMs === "number" &&
				Number.isFinite(row.afterWindowMs) &&
				row.afterWindowMs >= row.comparisonWindowMs,
		);
	}
}
interface ControlPosition {
	position: string;
	eventId: string;
	settled: boolean;
}
interface ControlEffect {
	eventId: string;
	position: string;
	receipt: number;
	owner: string;
	deliveryCount: number;
}
interface DeliveryControlEvidence {
	sourceCut: string;
	dial: {
		dials: number;
		before: number;
		after: number;
		status: string;
		terminal: string;
	};
	seed: number;
	nativeProfile: {
		broker: string;
		replicas?: number;
		maxmemory?: string;
		"maxmemory-policy"?: string;
		streams?: { replicas: number; storage: string }[];
		reserved?: number;
	};
	observations: (ControlPosition & {
		id: number;
		cut: string;
		verdict: string;
		detector: string;
		effects: ControlEffect[];
	})[];
	shutdown: {
		attempts: {
			fault: string;
			prepared: string[];
			retired: string[];
			activated: string[];
			calls: number;
			stopCompletions: number;
		}[];
		pending: ControlPosition;
		recovered: ControlPosition;
		effects: ControlEffect[];
	};
	oom: {
		limit: number;
		usedBytes: number;
		policy: string;
		nativeError: string;
		heldSettled: number;
		rejected: number;
		resumed: number;
		before: number;
		after: number;
	};
}

export function verifyDeliveryControls(node: string, rows: Observation[]) {
	for (const adapter of ["redis", "nats"]) {
		const matches = rows.filter(
			(r) =>
				r.type === "delivery-controls" &&
				r.node === node &&
				r.adapter === adapter,
		);
		assert.equal(
			matches.length,
			1,
			"missing or duplicate native delivery controls",
		);
		const {
			seed,
			nativeProfile,
			observations,
			shutdown,
			oom,
			sourceCut,
			dial,
		} = matches[0];
		const redis = adapter === "redis";
		assert.ok(
			typeof seed === "number" &&
				Number.isSafeInteger(seed) &&
				seed >= 0 &&
				seed <= 0xffffffff,
		);
		assert.ok(nativeProfile && observations && shutdown);
		assert.equal(sourceCut, seed & 1 ? "abandoned" : "callback-rejected");
		assert.deepEqual(dial, {
			dials: redis ? 2 : 1,
			before: redis ? 2 : 1,
			after: 0,
			status: "rejected",
			terminal: "stopped",
		});
		assert.equal(nativeProfile.broker, redis ? "8.10.3" : "2.15.3");
		if (redis) {
			assert.equal(nativeProfile.replicas, 1);
			assert.equal(nativeProfile.maxmemory, String(1024 ** 3));
			assert.equal(nativeProfile["maxmemory-policy"], "noeviction");
		} else {
			assert.equal(nativeProfile.reserved, 1024 ** 3);
			assert.equal(nativeProfile.streams?.length, 7);
			assert.ok(
				nativeProfile.streams.every(
					(s) => s.replicas === 3 && s.storage === "file",
				),
			);
		}
		const cuts = seed & 1 ? [false, true] : [true, false];
		const expected = [
			...cuts.flatMap((f) => [
				["source-abandon", f ? "lost-effect" : "healthy", "successor"],
				["successor-sentinel", "healthy", "successor"],
			]),
			...cuts.map((f) => [
				"after-ack",
				f ? "later-duplicate" : "healthy",
				"first",
			]),
			...cuts.map((f) => [
				"after-stop",
				f ? "missing-stop" : "healthy",
				f ? "stopped" : "successor",
			]),
			...cuts.flatMap((f) => [
				["held-first", "healthy", "first"],
				["held-second", f ? "all-to-one" : "healthy", f ? "first" : "second"],
			]),
		];
		assert.equal(observations.length, expected.length);
		const receipts = new Set<number>(),
			positions = new Set<string>(),
			identities = new Set<string>();
		const validatePosition = (proof: ControlPosition, settled: boolean) => {
			assert.equal(proof.settled, settled);
			assert.match(proof.position, redis ? /^[1-9]\d*-\d+$/ : /^[1-9]\d*$/);
			const [producer, id] = JSON.parse(proof.eventId);
			assert.equal(producer, "ingress");
			assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
		};
		const validateEffect = (
			effect: ControlEffect,
			proof: ControlPosition,
			owner: string,
			count: number,
		) => {
			assert.equal(effect.position, proof.position);
			assert.equal(effect.eventId, proof.eventId);
			assert.equal(effect.owner, owner);
			assert.equal(effect.deliveryCount, count);
			assert.ok(
				Number.isSafeInteger(effect.receipt) &&
					effect.receipt > 0 &&
					!receipts.has(effect.receipt),
			);
			receipts.add(effect.receipt);
		};
		for (const [index, observation] of observations.entries()) {
			const [cut, verdict, owner] = expected[index];
			assert.equal(observation.id, (seed % 99000) + index + 1);
			assert.deepEqual([observation.cut, observation.verdict], [cut, verdict]);
			validatePosition(observation, true);
			assert.ok(
				!positions.has(observation.position) &&
					!identities.has(observation.eventId),
			);
			positions.add(observation.position);
			identities.add(observation.eventId);
			if (!redis) assert.equal(observation.position, String(index + 1));
			const loss = verdict === "lost-effect",
				duplicate = verdict === "later-duplicate";
			assert.equal(
				observation.detector,
				loss
					? "LostEventsError"
					: duplicate
						? "LedgerEvidenceError"
						: "verified",
			);
			assert.equal(observation.effects.length, loss ? 0 : duplicate ? 2 : 1);
			for (const effect of observation.effects)
				validateEffect(
					effect,
					observation,
					owner,
					cut === "source-abandon" ? 2 : 1,
				);
			if (cut === "held-second" && verdict === "healthy")
				assert.ok(
					observation.effects[0].receipt <
						observations[index - 1].effects[0].receipt,
					"B made no independent progress while A was held",
				);
		}
		assert.equal(shutdown.attempts.length, 2);
		for (const [i, phase] of shutdown.attempts.entries()) {
			assert.equal(phase.fault, i === 0 ? "late-prepare" : "failed-prepare");
			assert.deepEqual(
				phase.prepared,
				i === 0 ? ["complete", "audit"] : ["complete"],
			);
			assert.deepEqual(phase.retired.toSorted(), phase.prepared.toSorted());
			assert.deepEqual(phase.activated, []);
			assert.equal(phase.calls, 0);
			assert.equal(phase.stopCompletions, i === 0 ? 2 : 0);
		}
		validatePosition(shutdown.pending, false);
		validatePosition(shutdown.recovered, true);
		assert.deepEqual(shutdown.recovered, {
			...shutdown.pending,
			settled: true,
		});
		assert.ok(
			!positions.has(shutdown.pending.position) &&
				!identities.has(shutdown.pending.eventId),
		);
		assert.equal(shutdown.effects.length, 1);
		validateEffect(shutdown.effects[0], shutdown.recovered, "successor", 1);
		if (redis) {
			assert.ok(oom);
			assert.equal(oom.limit, 1048576);
			assert.ok(
				Number.isSafeInteger(oom.usedBytes) && oom.usedBytes > oom.limit,
			);
			assert.deepEqual([oom.policy, oom.nativeError], ["noeviction", "OOM"]);
			assert.deepEqual(
				[oom.heldSettled, oom.rejected, oom.resumed],
				[24, 25, 26].map((n) => n + (seed % 99000)),
			);
			assert.equal(oom.before, observations.length + 1);
			assert.equal(oom.after, oom.before + 2);
		} else assert.equal(oom, undefined);
	}
}

export interface Observation
	extends
		Partial<WorkloadFailoverEvidence>,
		Partial<ParkingReplayEvidence>,
		Partial<DeliveryControlEvidence>,
		WorkloadSample {
	type?: string;
	node?: string;
	adapter?: string;
	publish?: string;
	effects?: number;
	parked?: number;
	operator?: string;
	useCase?: string;
	authority?: string;
	generation?: string;
	tunedPublishCount?: number;
	transientAttempts?: number;
	customDelayCalls?: number;
	suite?: string;
	backend?: string;
	kind?: string;
	scenario?: string;
	artifacts?: Archive[];
}

export async function readObservations(
	directory: string,
): Promise<Observation[]> {
	const observations: Observation[] = [];
	for (const name of await readdir(directory)) {
		const lines = (await readFile(join(directory, name), "utf8")).split("\n");
		for (const line of lines) if (line) observations.push(JSON.parse(line));
	}

	return observations;
}

export function validateObservations(
	gate: string,
	archives: Archive[],
	rows: Observation[],
) {
	const [node, scenario, backend, kind] = gate.split(" ");
	const observed = rows.find((row) => Array.isArray(row.artifacts));
	assert.deepEqual(
		observed?.artifacts,
		archives,
		`missing exact archive evidence: ${gate}`,
	);
	if (backend) {
		const cell = rows.filter(
			(row) =>
				row.backend === backend &&
				row.kind === kind &&
				row.scenario === scenario,
		);
		const start = cell.find((row) => row.type === "start");
		assert.ok(start);
		verifyWorkloadStart(start, node, backend, scenario, kind, archives);
		verifyWorkloadSamples(
			backend,
			scenario,
			kind,
			cell.filter((row) => row.type === "sample"),
			cell.find((row) => row.type === "spread"),
		);
	} else if (scenario === "packed-faults") {
		verifyWorkloadFailovers(node, rows, archives);
		verifyParkingReplay(node, rows);
		verifyDeliveryControls(node, rows);
		assert.deepEqual(
			rows
				.filter((row) => row.type === "packed-fault" && row.node === node)
				.map((row) => row.suite),
			faults,
			"incomplete fault qualification",
		);
	} else {
		for (const adapter of ["redis", "nats"]) {
			const observations = rows.filter(
				(row) => row.node === `v${node}` && row.adapter === adapter,
			);
			const provision = observations.filter(
				(r) => r.type === "packed-provision",
			);
			assert.deepEqual(
				provision.map((r) => r.useCase),
				["job", "service-event", "tuned"],
				"missing clean-install operator quickstart",
			);
			for (const row of provision) {
				assert.equal(
					row.operator,
					adapter === "redis"
						? "RedisTopologyOperator"
						: "NatsTopologyOperator",
				);
				assert.match(
					row.authority ?? "",
					/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
				);
				assert.match(
					row.generation ?? "",
					/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
				);
			}
			assert.equal(new Set(provision.map((r) => r.generation)).size, 3);
			assert.ok(
				observations.some((row) => row.publish === "unknown"),
				"missing lost reply observation",
			);
			assert.ok(
				observations.some(
					(row) =>
						row.tunedPublishCount === 32 &&
						row.transientAttempts === 2 &&
						row.customDelayCalls === (adapter === "redis" ? 0 : 1),
				),
				"missing tuned quickstart and retry observation",
			);
			for (const effects of [1, 2])
				assert.ok(
					observations.some(
						(row) => row.effects === effects && row.parked === effects,
					),
					"missing quickstart round trip",
				);
		}
	}
}
