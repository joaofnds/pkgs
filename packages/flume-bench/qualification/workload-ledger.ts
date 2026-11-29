import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { WorkerReport } from "./workload-inputs";
import type { NativeRecord, OracleSample } from "./workload-oracle";
export type Outcome = "confirmed" | "rejected" | "refused" | "unknown";
interface Offer {
	start: number;
	end?: number;
	outcome?: Outcome;
}
export function distribution(values: number[]) {
	values.sort((a, b) => a - b);
	const quantile = (p: number) =>
		values.length
			? Number(values[Math.ceil(values.length * p) - 1].toFixed(3))
			: null;
	return {
		n: values.length,
		p50: quantile(0.5),
		p95: quantile(0.95),
		p99: quantile(0.99),
	};
}
const exampleLimit = 8;
function requireSamePositions<T>(
	observed: Set<T>,
	expected: Set<T>,
	label: string,
) {
	const missing = [...expected].filter((id) => !observed.has(id));
	const extra = [...observed].filter((id) => !expected.has(id));
	if (missing.length || extra.length)
		throw new Error(
			`${label}: ${JSON.stringify({ missing: missing.length, extra: extra.length, missingExamples: missing.slice(0, exampleLimit), extraExamples: extra.slice(0, exampleLimit) })}`,
		);
}
interface WorkerClock {
	replica: number;
	errorMs: number;
}
const parentClock = { replica: -1, errorMs: 0 };
class Effect {
	constructor(private readonly scope: string) {}
	private readonly commitClock = new Map<number, WorkerClock>();
	private readonly ackClock = new Map<string, WorkerClock>();
	recordCommit(id: number, at: number, clock: WorkerClock) {
		this.commits.set(id, at);
		this.commitClock.set(id, clock);
	}
	commitAt(id: number, offeredAt: number) {
		const commit = this.commits.get(id);
		if (commit === undefined) return;
		assert.ok(
			commit + (this.commitClock.get(id)?.errorMs ?? 0) >= offeredAt,
			"host commit before this event was offered",
		);
		// The parent issued this event. Intersect the calibrated timestamp with that causal lower bound.
		return Math.max(commit, offeredAt);
	}
	validateNativeSettlement(id: number) {
		const commit = this.commits.get(id),
			observed = this.settled.get(id);
		assert.ok(commit !== undefined && observed !== undefined);
		const uncertainty = this.commitClock.get(id)?.errorMs ?? 0;
		if (observed + uncertainty < commit)
			throw new Error(
				`native settlement observed before host commit outside its clock uncertainty: ${JSON.stringify({ scope: this.scope, id, commit, observed, uncertainty })}`,
			);
	}
	validateAck(position: string, id: number, ack: number) {
		const commit = this.commits.get(id);
		if (commit === undefined) return;
		const ackClock = this.ackClock.get(position) ?? parentClock,
			commitClock = this.commitClock.get(id) ?? parentClock;
		const uncertainty =
			ackClock.replica === commitClock.replica
				? 0
				: ackClock.errorMs + commitClock.errorMs;
		if (ack + uncertainty < commit)
			throw new Error(
				`positive client ACK before host commit outside its clock uncertainty: ${JSON.stringify({ scope: this.scope, id, position, commit, ack, uncertainty, commitReplica: commitClock.replica, ackReplica: ackClock.replica })}`,
			);
	}
	readonly commits = new Map<number, number>();
	readonly clientAck = new Map<string, number>();
	readonly settled = new Map<number, number>();
	readonly unknown = new Map<
		string,
		{
			attempts: number;
			firstAt: number;
			lastAt: number;
			deliveryCount: number;
			cause: string;
		}
	>();
	readonly causes = new Map<string, number>();
	unknownAttempts = 0;
	positiveAttempts = 0;
	accountedPrefix = 0;
	recordClientOutcome(
		report: Extract<WorkerReport, { type: "ack" | "unconfirmed" }>,
		offset: number,
		clock: WorkerClock = parentClock,
	) {
		const at = report.at + offset;
		if (report.type === "ack") {
			this.positiveAttempts++;
			if (at < (this.clientAck.get(report.position) ?? Infinity)) {
				this.clientAck.set(report.position, at);
				this.ackClock.set(report.position, clock);
			}
			return;
		}
		this.unknownAttempts++;
		this.causes.set(report.cause, (this.causes.get(report.cause) ?? 0) + 1);
		const previous = this.unknown.get(report.position);
		this.unknown.set(report.position, {
			attempts: (previous?.attempts ?? 0) + 1,
			firstAt: Math.min(at, previous?.firstAt ?? Infinity),
			lastAt: Math.max(at, previous?.lastAt ?? -Infinity),
			deliveryCount: Math.max(report.count, previous?.deliveryCount ?? 0),
			cause: report.cause,
		});
	}
	clientObserved(position: string) {
		return this.clientAck.has(position) || this.unknown.has(position);
	}
	prefix = 0;
}
export class WorkloadLedger {
	readonly offers: Offer[] = [];
	readonly native: NativeRecord[] = [];
	readonly effects = new Map<string, Effect>();
	readonly peaks: Record<string, number> = {};
	redelivered = 0;
	parked = 0;
	replayed = 0;
	records = 0;
	constructor(scopes: readonly string[]) {
		for (const scope of scopes) this.effects.set(scope, new Effect(scope));
	}
	offer(start: number) {
		this.offers.push({ start });
		return this.offers.length;
	}
	outcome(id: number, end: number, outcome: Outcome) {
		this.offers[id - 1].end = end;
		this.offers[id - 1].outcome = outcome;
	}
	peak(key: string, value: number) {
		assert.ok(Number.isFinite(value), key);
		this.peaks[key] = Math.max(this.peaks[key] ?? 0, value);
	}
	observe(sample: OracleSample, at: number) {
		this.native.push(...sample.added);
		this.records = sample.records;
		this.parked = sample.parked;
		this.replayed = sample.replay;
		for (const [k, v] of Object.entries(sample.resources)) this.peak(k, v);
		let outstanding = 0;
		for (const [scope, effect] of this.effects) {
			const isSettled = sample.settledThrough.get(scope);
			assert.ok(isSettled);
			while (effect.prefix < this.native.length) {
				const row = this.native[effect.prefix];
				if (!isSettled(row.position)) break;
				if (!effect.settled.has(row.id)) effect.settled.set(row.id, at);
				effect.prefix++;
			}
			outstanding += sample.records - effect.prefix;
		}
		this.peak("unconfirmedNativeEntitlements", outstanding);
	}
	firstRecoveryMs(availableAt: number): Record<string, number | null> {
		return Object.fromEntries(
			Array.from(this.effects, ([scope, effect]) => {
				let first = Infinity;
				for (const [id, observedAt] of effect.settled) {
					const commit = effect.commitAt(
						id,
						this.offers[id - 1]?.start ?? -Infinity,
					);
					if (commit === undefined) continue;
					const provenAt = Math.max(commit, observedAt);
					if (provenAt >= availableAt) first = Math.min(first, provenAt);
				}
				return [scope, Number.isFinite(first) ? first - availableAt : null];
			}),
		);
	}
	drained() {
		if (this.records !== this.native.length) return false;
		for (const effect of this.effects.values()) {
			while (effect.accountedPrefix < effect.prefix) {
				const row = this.native[effect.accountedPrefix];
				if (!effect.commits.has(row.id) || !effect.clientObserved(row.position))
					break;
				effect.accountedPrefix++;
			}
			if (effect.accountedPrefix !== this.records) return false;
		}
		return true;
	}
	clientEvidence() {
		return Object.fromEntries(
			Array.from(this.effects, ([scope, effect]) => {
				const missing = [];
				const unknown = [];
				for (const [position, attempts] of effect.unknown) {
					if (unknown.length >= exampleLimit) break;
					unknown.push({
						position,
						id: null as number | null,
						...attempts,
						clientConfirmed: effect.clientAck.has(position),
						nativeConfirmed: false,
						hostCommitted: false,
					});
				}
				let overlaps = 0,
					nativePositiveUnknown = 0,
					missingCount = 0;
				for (const [index, row] of this.native.entries()) {
					const clientConfirmed = effect.clientAck.has(row.position);
					const unconfirmed = effect.unknown.get(row.position);
					const nativeConfirmed = index < effect.prefix,
						hostCommitted = effect.commits.has(row.id);
					if (
						!nativeConfirmed ||
						!hostCommitted ||
						(!clientConfirmed && !unconfirmed)
					) {
						missingCount++;
						if (missing.length < exampleLimit)
							missing.push({
								...row,
								clientConfirmed,
								unconfirmed: !!unconfirmed,
								nativeConfirmed,
								hostCommitted,
							});
					}
					if (!unconfirmed) continue;
					if (clientConfirmed) overlaps++;
					if (nativeConfirmed && hostCommitted) nativePositiveUnknown++;
					const example = unknown.find(
						(entry) => entry.position === row.position,
					);
					if (example) {
						example.id = row.id;
						example.nativeConfirmed = nativeConfirmed;
						example.hostCommitted = hostCommitted;
					}
				}
				return [
					scope,
					{
						confirmedAttempts: effect.positiveAttempts,
						confirmedPositions: effect.clientAck.size,
						unconfirmedAttempts: effect.unknownAttempts,
						unconfirmedPositions: effect.unknown.size,
						bothOutcomes: overlaps,
						independentlySettledUnconfirmedPositions: nativePositiveUnknown,
						causes: Object.fromEntries(effect.causes),
						unconfirmedExamples: unknown,
						nativeSettledPositions: effect.prefix,
						hostReceipts: effect.commits.size,
						unresolvedObservedPositions: missingCount,
						unresolvedExamples: missing,
					},
				] as const;
			}),
		);
	}
	reconcile(scope: string, dbPath: string) {
		using db = new DatabaseSync(dbPath, { readOnly: true });
		const effect = this.effects.get(scope);
		assert.ok(effect);
		const rows = db.prepare("SELECT id FROM completed ORDER BY id").all();
		const nativeIds = new Set(this.native.map((r) => r.id));
		for (const id of nativeIds)
			assert.ok(
				this.offers[id - 1]?.outcome,
				"unoffered event in native history",
			);
		requireSamePositions(
			new Set(rows.map((row) => Number(row.id))),
			nativeIds,
			"durable SQLite receipts must match native ids",
		);
		requireSamePositions(
			new Set(effect.commits.keys()),
			nativeIds,
			"reported commits must match native ids",
		);
		requireSamePositions(
			new Set(effect.settled.keys()),
			nativeIds,
			"native settlements must match native ids",
		);
		requireSamePositions(
			new Set([...effect.clientAck.keys(), ...effect.unknown.keys()]),
			new Set(this.native.map((row) => row.position)),
			"client settlement observations must match native positions",
		);
		for (const row of this.native) {
			effect.validateNativeSettlement(row.id);
			const ack = effect.clientAck.get(row.position);
			if (ack !== undefined) effect.validateAck(row.position, row.id, ack);
		}
		for (let id = 1; id <= this.offers.length; id++) {
			const outcome = this.offers[id - 1].outcome;
			if (outcome === "confirmed")
				assert.ok(
					nativeIds.has(id),
					"confirmed event absent from native history",
				);
			if (outcome === "rejected" || outcome === "refused")
				assert.ok(
					!nativeIds.has(id),
					"definitively rejected event reached native broker",
				);
		}
	}
	window(start: number, end: number, firstOffer = 0) {
		const timingCohorts = {
			confirmedInWindow: 0,
			confirmedAfterWindow: 0,
			commitsInWindow: 0,
			commitsAfterWindow: 0,
			inWindowCommitsWithPositiveAck: 0,
		};
		const counts = {
			offered: 0,
			confirmed: 0,
			refused: 0,
			rejected: 0,
			unknown: 0,
			unfinishedPublish: 0,
		};
		const publish: Record<Outcome, number[]> = {
			confirmed: [],
			refused: [],
			rejected: [],
			unknown: [],
		};
		const admittedToEffect: number[] = [],
			effectToOracle: number[] = [],
			effectToClientAck: number[] = [];
		let unfinishedEffect = 0,
			unfinishedSettlement = 0,
			settled = 0,
			earlierThanObservedAdmission = 0;
		const firstAck = new Map<Effect, Map<number, number>>();
		for (const effect of this.effects.values()) {
			const byId = new Map<number, number>();
			for (const row of this.native) {
				const ack = effect.clientAck.get(row.position);
				if (ack !== undefined) effect.validateAck(row.position, row.id, ack);
				if (ack !== undefined && ack < (byId.get(row.id) ?? Infinity))
					byId.set(row.id, ack);
			}
			firstAck.set(effect, byId);
		}
		const inWindow = (t: number) => t >= start && t < end;
		for (let index = firstOffer; index < this.offers.length; index++) {
			const offer = this.offers[index];
			if (offer.outcome === "confirmed" && offer.end !== undefined) {
				if (inWindow(offer.end)) timingCohorts.confirmedInWindow++;
				if (offer.end >= end) timingCohorts.confirmedAfterWindow++;
			}
			if (inWindow(offer.start)) {
				counts.offered++;
				if (offer.end !== undefined && offer.outcome) {
					counts[offer.outcome]++;
					publish[offer.outcome].push(offer.end - offer.start);
				} else counts.unfinishedPublish++;
			}
			for (const effect of this.effects.values()) {
				const id = index + 1,
					commit = effect.commits.get(id),
					terminal = effect.settled.get(id);
				const ack = firstAck.get(effect)?.get(id);
				const commitAt = effect.commitAt(id, offer.start);
				const provenAt =
					commitAt !== undefined && terminal !== undefined
						? Math.max(commitAt, terminal)
						: undefined;
				if (commitAt !== undefined && commitAt >= end)
					timingCohorts.commitsAfterWindow++;
				if (
					offer.outcome === "confirmed" &&
					offer.end !== undefined &&
					inWindow(offer.end)
				) {
					if (commit === undefined) unfinishedEffect++;
					else {
						admittedToEffect.push(commit - offer.end);
						if (commit < offer.end) earlierThanObservedAdmission++;
					}
				}
				if (
					commit !== undefined &&
					commitAt !== undefined &&
					inWindow(commitAt)
				) {
					timingCohorts.commitsInWindow++;
					if (ack !== undefined) timingCohorts.inWindowCommitsWithPositiveAck++;
					if (provenAt === undefined) unfinishedSettlement++;
					else effectToOracle.push(provenAt - commitAt);
					if (typeof ack === "number") effectToClientAck.push(ack - commit);
				}
				if (provenAt !== undefined && inWindow(provenAt)) settled++;
			}
		}
		const seconds = (end - start) / 1000;
		return {
			seconds,
			counts,
			timingCohorts,
			settledInWindow: settled,
			settledPerSecond: settled / seconds,
			unfinishedEffect,
			unfinishedSettlement,
			earlierThanObservedAdmission,
			publishMs: Object.fromEntries(
				Object.entries(publish).map(([k, v]) => [k, distribution(v)]),
			),
			admittedToCommitMs: distribution(admittedToEffect),
			commitToOracleMs: distribution(effectToOracle),
			commitToClientAckMs: distribution(effectToClientAck),
		};
	}
}

// Keep catch-up below one eighth of the reference 64-call producer window. This is an
// injection-quality tolerance, measured independently for every phase, including bursts.
export function offerPacing(
	starts: readonly number[],
	start: number,
	rate: number,
	planned: number,
	maxCount: number,
) {
	const intervalMs = 1000 / rate,
		catchUpLimit = Math.floor(maxCount / 8),
		end = start + planned * intervalMs;
	let first = 0,
		maxOffersInInterval = 0,
		maxLagMs = 0,
		maxEarlyMs = 0,
		lateByInterval = 0,
		outsideWindow = 0;
	for (const [i, at] of starts.entries()) {
		const lag = at - (start + i * intervalMs);
		maxLagMs = Math.max(maxLagMs, lag);
		maxEarlyMs = Math.max(maxEarlyMs, -lag);
		if (lag >= intervalMs) lateByInterval++;
		if (at < start || at >= end) outsideWindow++;
		while (first < i && at - starts[first] >= intervalMs) first++;
		maxOffersInInterval = Math.max(maxOffersInInterval, i - first + 1);
	}
	const omitted = planned - starts.length;
	const valid =
		omitted === 0 &&
		outsideWindow === 0 &&
		maxOffersInInterval <= catchUpLimit &&
		maxLagMs <= catchUpLimit * intervalMs &&
		maxEarlyMs <= intervalMs;
	return {
		intervalMs,
		catchUpLimit,
		planned,
		issued: starts.length,
		omitted,
		outsideWindow,
		lateByInterval,
		maxLagMs,
		maxEarlyMs,
		maxOffersInInterval,
		valid,
	};
}
