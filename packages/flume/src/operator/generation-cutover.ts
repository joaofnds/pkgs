import { randomUUID } from "node:crypto";
import { validateAddressPart } from "../domain/address-part";
import { DeploymentJournal, OperationCheckpoint } from "./deployment-journal";
import {
	type EndpointFence,
	eligibleEndpoints,
	evidenceReference,
} from "./endpoint-fence";
import type {
	SettlementEvidenceRead,
	SettlementEvidenceReads,
} from "./settlement-evidence-reads";

export interface GenerationChange {
	readonly from: string | null;
	readonly to: string;
	readonly expectedRevision: number;
}

export interface GenerationIntent {
	readonly operationId: string;
	readonly authority: string;
	readonly from: string | null;
	readonly to: string;
	readonly endpoints: readonly string[];
	/** Names the registered physical resources and the independent source of entitlements. */
	readonly inventory: string;
}

export type GenerationFence = EndpointFence;

export interface GenerationCoverage {
	readonly status: "complete" | "gap" | "unknown";
	/** A retained reconciliation report including unread, pending and uncertain work. */
	readonly report: string;
}

export interface GenerationDomain {
	readonly endpoints: readonly string[];
	verifyAuthority(authority: string): Promise<void>;
	/** Atomically replace the preceding attempt token, invalidating any in-flight commit from that attempt. */
	reserve(
		intent: GenerationIntent,
		attempt: string,
	): Promise<"reserved" | "active">;
	commit(intent: GenerationIntent, attempt: string): Promise<void>;
	verifyActive(intent: GenerationIntent): Promise<void>;
	/** Close both generations on every ingress and preserve previously admitted work. */
	contain(intent: GenerationIntent): Promise<void>;
	inventory(change: GenerationChange): Promise<string>;
	withdraw(intent: GenerationIntent): Promise<GenerationFence>;
	verifyFence(intent: GenerationIntent, fence: GenerationFence): Promise<void>;
	reconcile(
		intent: GenerationIntent,
		fence: GenerationFence,
		/** Use for read-only coverage queries. Submit idempotent repairs separately with native deadlines. */
		readEvidence: SettlementEvidenceRead,
	): Promise<GenerationCoverage>;
	verifyCoverage(
		intent: GenerationIntent,
		fence: GenerationFence,
		report: string,
		signal: AbortSignal,
	): Promise<void>;
	/** Idempotently enables this exact successor. A lost result can repeat this call. */
	admit(
		intent: GenerationIntent,
		fence: GenerationFence,
		report: string,
	): Promise<void>;
	verifyAdmission(intent: GenerationIntent): Promise<void>;
}

interface CutoverProgress {
	readonly fence: GenerationFence;
	readonly coverage?: GenerationCoverage;
	readonly admissionStarted?: boolean;
}

const activation = "generation.activate";

export class GenerationCutover {
	private readonly endpoints: readonly string[];
	private readonly evidence: SettlementEvidenceReads;

	constructor(
		private readonly journal: DeploymentJournal,
		private readonly domain: GenerationDomain,
		options?: { readonly evidenceTimeoutMs?: number },
	) {
		this.endpoints = eligibleEndpoints(domain.endpoints);
		this.evidence = journal.settlementEvidenceReads({
			timeoutMs: options?.evidenceTimeoutMs ?? 30_000,
		});
	}

	async activate(
		change: GenerationChange,
	): Promise<{ generation: string; report: string }> {
		const { from, to, expectedRevision } = change;
		const read = this.evidence.budget();
		if (from !== null) validateAddressPart(from, "cutover.from");
		validateAddressPart(to, "cutover.to");
		if (from === to)
			throw new Error("successor must have a fresh physical generation");

		const command = {
			kind: activation,
			target: to,
			contract: JSON.stringify([from, to, this.endpoints]),
			expectedRevision,
		};
		const capture = async (operationId: string) => {
			if ((this.journal.latestTarget(activation) ?? null) !== from)
				throw new Error(
					"current generation differs from the proposed predecessor",
				);
			if (this.journal.receipt(activation, to) !== undefined)
				throw new Error("a retired generation cannot be reactivated");
			await this.domain.verifyAuthority(this.journal.status().authority);
			const inventory = evidenceReference(
				await this.domain.inventory({ from, to, expectedRevision }),
			);
			const intent: GenerationIntent = {
				from,
				to,
				operationId,
				authority: this.journal.status().authority,
				endpoints: this.endpoints,
				inventory,
			};
			return JSON.stringify(intent);
		};
		const resume = async (
			record: string,
			operationId: string,
			checkpoint: OperationCheckpoint,
		) => {
			const intent: GenerationIntent = JSON.parse(record);
			if (
				intent.operationId !== operationId ||
				intent.authority !== this.journal.status().authority ||
				intent.from !== from ||
				intent.to !== to ||
				JSON.stringify(intent.endpoints) !== JSON.stringify(this.endpoints)
			)
				throw new Error(
					"persisted cutover belongs to a different deployment or generation",
				);
			await this.domain.verifyAuthority(intent.authority);
			const attempt = randomUUID();
			const witness = await this.domain.reserve(intent, attempt);
			let progress: CutoverProgress | undefined = checkpoint.saved
				? JSON.parse(checkpoint.saved)
				: undefined;
			if (witness === "active") {
				if (
					!progress?.admissionStarted ||
					progress.coverage?.status !== "complete"
				)
					throw new Error(
						"deployment activation differs from the stored admission checkpoint",
					);
				await this.domain.verifyActive(intent);
				return JSON.stringify({
					generation: to,
					report: progress.coverage.report,
					intent,
					fence: progress.fence,
				});
			}
			if (witness !== "reserved")
				throw new Error("generation reservation unconfirmed");
			if (!progress) {
				const withdrawn = await this.domain.withdraw(intent);
				const fence = {
					receipt: evidenceReference(withdrawn.receipt),
					endpoints: eligibleEndpoints(withdrawn.endpoints),
				};
				if (JSON.stringify(fence.endpoints) !== JSON.stringify(this.endpoints))
					throw new Error("fence omitted an eligible endpoint");
				progress = { fence };
				checkpoint.save(JSON.stringify(progress));
			}
			const { fence } = progress;
			let completedReport: string;
			try {
				await this.domain.verifyFence(intent, fence);
				// A restored checkpoint can predate a successor credential that already accepted work.
				await this.domain.contain(intent);
				const { status, report } = await this.domain.reconcile(
					intent,
					fence,
					read,
				);
				const coverage = { status, report: evidenceReference(report) };
				checkpoint.save(JSON.stringify({ fence, coverage }));
				if (coverage.status !== "complete")
					throw new Error(
						`generation coverage ${coverage.status}: ${coverage.report}`,
					);
				await read((signal) =>
					this.domain.verifyCoverage(intent, fence, coverage.report, signal),
				);
				checkpoint.save(
					JSON.stringify({ fence, coverage, admissionStarted: true }),
				);
				await this.domain.admit(intent, fence, coverage.report);
				await this.domain.verifyAdmission(intent);
				completedReport = coverage.report;
			} catch (error) {
				try {
					await this.domain.contain(intent);
					if (checkpoint.saved) {
						const saved: CutoverProgress = JSON.parse(checkpoint.saved);
						if (saved.admissionStarted)
							checkpoint.save(
								JSON.stringify({
									fence: saved.fence,
									coverage: saved.coverage,
								}),
							);
					}
				} catch (failure) {
					throw new AggregateError(
						[error, failure],
						"generation change failed and ingress closure is unconfirmed",
						{ cause: error },
					);
				}
				throw error;
			}
			// After an ambiguous witness commit, recovery must read its outcome before altering ingress.
			await this.domain.commit(intent, attempt);
			return JSON.stringify({
				generation: to,
				report: completedReport,
				intent,
				fence,
			});
		};
		const { generation, report, intent } = JSON.parse(
			await this.journal.execute(command, {
				capture,
				apply: resume,
				reconcile: resume,
			}),
		);
		await this.domain.verifyActive(intent);
		return { generation, report };
	}

	/** Recheck both sides of the completed transition inside the operator's cleanup command. */
	async verifyRetired(generation: string, successor: string): Promise<void> {
		const saved = this.journal.receipt(activation, successor);
		if (!saved || this.journal.latestTarget(activation) !== successor)
			throw new Error("no current successor activation receipt");
		const {
			intent,
			fence,
			report,
		}: { intent: GenerationIntent; fence: GenerationFence; report: string } =
			JSON.parse(saved);
		if (
			intent.from !== generation ||
			intent.to !== successor ||
			intent.authority !== this.journal.status().authority ||
			JSON.stringify(intent.endpoints) !== JSON.stringify(this.endpoints)
		)
			throw new Error("retirement differs from the verified transition");
		await this.domain.verifyActive(intent);
		await this.domain.verifyFence(intent, fence);
		await this.evidence.budget()((signal) =>
			this.domain.verifyCoverage(intent, fence, report, signal),
		);
	}
}
