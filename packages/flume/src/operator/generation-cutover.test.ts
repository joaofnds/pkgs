import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentJournal } from "./deployment-journal";
import {
	GenerationCoverage,
	GenerationCutover,
	GenerationDomain,
} from "./generation-cutover";

it.each(["before recovery", "after reservation"] as const)(
	"recovers a lost commit reply when the old request arrives %s",
	async (timing) => {
		const scratch = mkdtempSync(join(tmpdir(), "flume-delayed-commit-"));
		try {
			const path = join(scratch, "deployment");
			const journal = DeploymentJournal.create(path, "jobs");
			const endpoints = ["primary", "replica"];
			let active = false;
			let reservation = "";
			let earlier: string | undefined;
			let lateAccepted: boolean | undefined;
			let admissions = 0;
			const publish = (token: string) => {
				if (token !== reservation) return false;
				active = true;
				return true;
			};
			const domain: GenerationDomain = {
				endpoints,
				verifyAuthority: async () => {},
				inventory: async () => "store",
				reserve: async (_intent, token) => {
					if (active) return "active";
					reservation = token;
					if (earlier) lateAccepted = publish(earlier);
					return "reserved";
				},
				commit: async (_intent, token) => {
					if (!earlier) {
						earlier = token;
						if (timing === "before recovery") lateAccepted = publish(token);
						throw new Error("lost acknowledgement");
					}
					expect(publish(token)).toBe(true);
				},
				verifyActive: async () => {
					expect(active).toBe(true);
				},
				withdraw: async () => ({ endpoints, receipt: "retired" }),
				verifyFence: async () => {},
				contain: async () => {
					expect(active).toBe(false);
				},
				reconcile: async () => ({ status: "complete", report: "covered" }),
				verifyCoverage: async () => {},
				admit: async () => {
					admissions++;
				},
				verifyAdmission: async () => {},
			};
			const change = { from: null, to: "blue", expectedRevision: 0 };
			await expect(
				new GenerationCutover(journal, domain).activate(change),
			).rejects.toThrow("lost acknowledgement");

			const restarted = new GenerationCutover(
				DeploymentJournal.open(path, "jobs"),
				domain,
			);
			expect(await restarted.activate(change)).toEqual({
				generation: "blue",
				report: "covered",
			});
			expect(lateAccepted).toBe(timing === "before recovery");
			expect(admissions).toBe(timing === "before recovery" ? 1 : 2);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	},
);

it("restarts after each partial admission without reopening the predecessor or forgetting unproven work", async () => {
	const scratch = mkdtempSync(join(tmpdir(), "flume-generation-"));
	try {
		const nodes = ["a", "b", "c"];
		for (const failingNode of nodes) {
			const path = join(scratch, failingNode);
			const journal = DeploymentJournal.create(path, "jobs");
			const credentials = new Map<string, string>();
			const closed = new Map<string, string>();
			let proof: GenerationCoverage = {
				status: "complete",
				report: "empty-inventory",
			};
			let interrupt = true;
			let holdEvidence = false;
			const pendingEvidence = Promise.withResolvers<void>();
			let fences = 0;
			let active: string | null = null;
			let pending: string | undefined;
			const domain: GenerationDomain = {
				endpoints: nodes,
				verifyAuthority: async (authority) => {
					expect(authority).toBe(journal.status().authority);
				},
				reserve: async (intent) => {
					if (active === intent.to && pending === undefined) return "active";
					if (
						active !== intent.from ||
						(pending && pending !== intent.operationId)
					)
						throw new Error("stale generation");
					pending = intent.operationId;
					return "reserved";
				},
				commit: async (intent) => {
					expect(pending).toBe(intent.operationId);
					active = intent.to;
					pending = undefined;
				},
				verifyActive: async (intent) => {
					expect(active).toBe(intent.to);
				},
				contain: async () => {
					credentials.clear();
				},
				inventory: async () => "retained job ledger",
				withdraw: async (intent) => {
					fences++;
					for (const node of nodes) {
						credentials.delete(node);
						closed.set(node, intent.operationId);
					}
					return { receipt: intent.operationId, endpoints: nodes };
				},
				verifyFence: async (intent, fence) => {
					for (const node of nodes) {
						if (
							closed.get(node) !== fence.receipt ||
							(intent.from && credentials.get(node) === intent.from)
						)
							throw new Error("former principal can still enter");
					}
				},
				reconcile: async () => {
					expect(credentials.size).toBe(0);
					return proof;
				},
				verifyCoverage: async (_intent, _fence, report) => {
					if (holdEvidence) await pendingEvidence.promise;
					if (proof.status !== "complete" || proof.report !== report)
						throw new Error("effect evidence expired");
				},
				admit: async (intent) => {
					for (const node of nodes) {
						credentials.set(node, intent.to);
						if (intent.to === "green" && node === failingNode && interrupt) {
							interrupt = false;
							throw new Error("operator lost after admission");
						}
					}
				},
				verifyAdmission: async (intent) => {
					expect([...credentials.values()]).toEqual(nodes.map(() => intent.to));
				},
			};
			const first = new GenerationCutover(journal, domain);
			await first.activate({ from: null, to: "blue", expectedRevision: 0 });
			const change = { from: "blue", to: "green", expectedRevision: 1 };
			proof = { status: "unknown", report: "missing effect receipt" };
			await expect(first.activate(change)).rejects.toThrow(/coverage unknown/);
			expect(credentials.size).toBe(0);
			expect(journal.status().pending?.checkpoint).toContain(
				"missing effect receipt",
			);
			await expect(first.activate({ ...change, to: "red" })).rejects.toThrow(
				/operation is pending/,
			);

			proof = { status: "complete", report: "recovered effect receipt" };
			await expect(first.activate(change)).rejects.toThrow(/operator lost/);
			expect(credentials.size).toBe(0);
			const reopened = new GenerationCutover(
				DeploymentJournal.open(path, "jobs"),
				domain,
			);
			credentials.set(failingNode, "blue");
			await expect(reopened.activate(change)).rejects.toThrow(
				/former principal/,
			);
			credentials.delete(failingNode);
			credentials.set(failingNode, "green");
			proof = { status: "unknown", report: "effect evidence expired" };
			await expect(reopened.activate(change)).rejects.toThrow(
				/effect evidence expired/,
			);
			proof = { status: "complete", report: "recovered effect receipt" };
			holdEvidence = true;
			const bounded = new GenerationCutover(journal, domain, {
				evidenceTimeoutMs: 250,
			});
			await expect(bounded.activate(change)).rejects.toMatchObject({
				reason: "timeout",
			});
			await expect(reopened.activate(change)).rejects.toMatchObject({
				reason: "busy",
			});
			expect(credentials.size).toBe(0);
			holdEvidence = false;
			pendingEvidence.resolve();
			await pendingEvidence.promise;
			expect(await reopened.activate(change)).toEqual({
				generation: "green",
				report: proof.report,
			});
			expect(fences).toBe(2);
			await expect(
				reopened.activate({ from: "green", to: "blue", expectedRevision: 2 }),
			).rejects.toThrow(/retired generation/);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
