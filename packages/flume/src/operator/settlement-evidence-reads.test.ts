import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { DeploymentJournal } from "./deployment-journal";
import { SettlementEvidenceReads } from "./settlement-evidence-reads";

it("releases the journal writer on timeout and retains one physical evidence lookup across processes until completion", async () => {
	const parent = mkdtempSync(join(tmpdir(), "flume-proof-read-")),
		directory = join(parent, "journal");
	const held = Promise.withResolvers<string>();
	const owner = DeploymentJournal.create(directory, "read-bound");
	let requested: AbortSignal | undefined,
		calls = 0;
	try {
		const run = owner.settlementEvidenceReads({ timeoutMs: 250 }).budget();
		const command = {
			kind: "inspect",
			target: "one",
			contract: "g",
			expectedRevision: 0,
		};
		const mutate = () => {
			throw new Error("unproved mutation");
		};
		await expect(
			owner.execute(command, {
				capture: () =>
					run((signal) => {
						calls++;
						requested = signal;
						return held.promise;
					}),
				apply: mutate,
				reconcile: mutate,
			}),
		).rejects.toMatchObject({ reason: "timeout" });
		expect(requested?.aborted).toBe(true);
		expect(owner.status().pending).toBeUndefined();
		const reopened = DeploymentJournal.open(directory, "read-bound");
		await expect(
			reopened.execute(
				{ ...command, target: "other" },
				{
					capture: async () => "ready",
					apply: async () => "done",
					reconcile: mutate,
				},
			),
		).resolves.toBe("done");
		for (let i = 0; i < 5; i++)
			await expect(
				reopened.settlementEvidenceReads().budget()(async () => {
					calls++;
					return "second";
				}),
			).rejects.toMatchObject({ reason: "busy" });
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			const {DeploymentJournal}=require(process.argv[1]);
			const owner=DeploymentJournal.open(process.argv[2],"read-bound");
			try{await owner.settlementEvidenceReads().budget()(async()=>{throw Error("entered host")});process.exitCode=1;}
			catch(cause){process.exitCode=cause.reason==="busy"?0:2;}
		`,
				join(__dirname, "deployment-journal.ts"),
				directory,
			],
			{ stdout: "ignore", stderr: "pipe" },
		);
		expect(await child.exited).toBe(0);
		expect(calls).toBe(1);
		held.resolve("late");
		await setImmediate();
		await expect(
			reopened.settlementEvidenceReads().budget()(async () => {
				calls++;
				return "fresh";
			}),
		).resolves.toBe("fresh");
		expect(calls).toBe(2);
	} finally {
		held.resolve("late");
		await setImmediate();
		rmSync(parent, { recursive: true, force: true });
	}
});

it("requires the deployment's initialized read permit and rejects invalid deadlines before the host call", async () => {
	const parent = mkdtempSync(join(tmpdir(), "flume-proof-read-"));
	try {
		for (const timeoutMs of [0, -1, 1.5, Infinity, 2147483648])
			expect(
				() => new SettlementEvidenceReads(parent, { timeoutMs }),
			).toThrow();
		await expect(
			new SettlementEvidenceReads(parent).budget()(async () => "entered"),
		).rejects.toThrow();
		expect(existsSync(join(parent, "evidence.sqlite"))).toBe(false);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

it("holds an unanswered provider read across garbage collection and admits recovery after its process exits", async () => {
	const root = mkdtempSync(join(tmpdir(), "flume-proof-read-")),
		directory = join(root, "journal");
	const journal = DeploymentJournal.create(directory, "read-bound");
	try {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			const {DeploymentJournal}=require(process.argv[1]);
			const journal=DeploymentJournal.open(process.argv[2],"read-bound");
			let asked=false;
			try{await journal.settlementEvidenceReads({timeoutMs:250}).budget()(()=>{asked=true;return new Promise(()=>{});});process.exitCode=1;}
			catch(e){if(e.reason!=="timeout")throw e;}
			if(!asked)process.exit(3);
			for(let i=0;i<3;i++){Bun.gc(true);await new Promise(setImmediate);}
			try{await journal.settlementEvidenceReads().budget()(async()=>1);process.exitCode=2;}catch(e){if(e.reason!=="busy")throw e;}
		`,
				join(__dirname, "deployment-journal.ts"),
				directory,
			],
			{ stdout: "ignore", stderr: "pipe" },
		);
		expect(await child.exited).toBe(0);
		await expect(
			journal.settlementEvidenceReads().budget()(async () => "available"),
		).resolves.toBe("available");
	} finally {
		rmSync(root, { recursive: true });
	}
});

it("shares the available evidence time across capture and revalidation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "flume-proof-read-"));
	try {
		const journal = DeploymentJournal.create(
			join(dir, "journal"),
			"read-bound",
		);
		const read = journal.settlementEvidenceReads({ timeoutMs: 500 }).budget();
		const host = (signal: AbortSignal) =>
			new Promise<number>((resolve, reject) => {
				const timer = setTimeout(() => resolve(1), 300);
				signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						reject(signal.reason);
					},
					{ once: true },
				);
			});
		expect(await read(host)).toBe(1);
		await expect(read(host)).rejects.toMatchObject({ reason: "timeout" });
		await setImmediate();
		expect(
			await journal.settlementEvidenceReads().budget()(async () => 2),
		).toBe(2);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
