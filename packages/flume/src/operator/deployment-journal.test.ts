import { expect, it } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentJournal } from "./deployment-journal";

it("refuses nonpersistable command text before a broker can receive it", async () => {
	const root = mkdtempSync(join(tmpdir(), "flume-encoding-"));
	try {
		const journal = DeploymentJournal.create(join(root, "journal"), "jobs");
		const unreachable = async () => {
			throw new Error("broker was called");
		};
		const command = {
			kind: "register",
			target: "topic",
			contract: "v1",
			expectedRevision: 0,
		};
		const effect = {
			capture: async () => "bad\ud800text",
			apply: unreachable,
			reconcile: unreachable,
		};
		await expect(
			journal.execute({ ...command, target: "bad\ud800target" }, effect),
		).rejects.toThrow(/invalid topology target/);
		await expect(journal.execute(command, effect)).rejects.toThrow(
			/invalid topology intent/,
		);
		expect(journal.status().pending).toBeUndefined();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("preserves an incomplete directory for inspection and refuses a copied deployment authority", () => {
	const scratch = mkdtempSync(join(tmpdir(), "flume-owner-"));
	try {
		const incomplete = join(scratch, "incomplete");
		mkdirSync(incomplete);
		expect(() => DeploymentJournal.create(incomplete, "jobs")).toThrow(
			/exists/,
		);
		expect(() => DeploymentJournal.open(incomplete, "jobs")).toThrow(
			/missing deployment/,
		);
		expect(readdirSync(incomplete)).toEqual([]);

		const original = join(scratch, "original");
		const duplicate = join(scratch, "copy");
		const owner = DeploymentJournal.create(original, "jobs");
		cpSync(original, duplicate, { recursive: true });
		expect(() => DeploymentJournal.open(duplicate, "jobs")).toThrow(
			/another authority or location/,
		);
		expect(DeploymentJournal.open(original, "jobs").status()).toEqual(
			owner.status(),
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

it("retires an uncertain trim without replaying it or recording a successful deletion", async () => {
	const scratch = mkdtempSync(join(tmpdir(), "flume-incident-"));
	try {
		const directory = join(scratch, "jobs");
		const owner = DeploymentJournal.create(directory, "jobs");
		const command = {
			kind: "redis.trim",
			target: "blue/orders",
			contract: "v1",
			expectedRevision: 0,
		};
		const unreachable = async () => {
			throw new Error("lost broker reply");
		};
		const operation = {
			capture: async () => "before 44-0",
			apply: unreachable,
			reconcile: unreachable,
		};
		await expect(owner.execute(command, operation)).rejects.toThrow(
			"lost broker reply",
		);
		const id = owner.status().pending?.operationId;
		if (!id) throw new Error("missing pending trim");
		const inventory = {
			endpoints: ["primary", "replica"],
			receipt: "old admin and both volume identities",
		};
		let retired = ["primary"];
		const domain = {
			inventory: async () => inventory,
			retire: async () => {},
			verify: async () => ({
				endpoints: retired,
				receipt: "old connections and submitting credentials retired",
			}),
		};

		await expect(owner.retirePendingRetention(id, domain)).rejects.toThrow(
			/eligible endpoint/,
		);
		const reopened = DeploymentJournal.open(directory, "jobs");
		await expect(reopened.execute(command, operation)).rejects.toThrow(
			/retirement/,
		);
		expect(reopened.status().pending?.intent).toBe("before 44-0");
		retired = ["replica", "primary"];
		const result = await reopened.retirePendingRetention(id, domain);

		expect(result.outcome).toBe("unknown");
		expect(result.command.intent).toBe("before 44-0");
		expect(reopened.receipt(command.kind, command.target)).toBeUndefined();
		expect(reopened.status().revision).toBe(1);
		expect(reopened.status().pending).toBeUndefined();
		await expect(reopened.execute(command, operation)).rejects.toThrow(/stale/);
		expect(await reopened.retirePendingRetention(id, domain)).toEqual(result);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

it("resumes the saved enrollment boundary after an operator loses the broker reply", async () => {
	const scratch = mkdtempSync(join(tmpdir(), "flume-owner-"));
	try {
		const path = join(scratch, "deployment");
		const owner = DeploymentJournal.create(path, "jobs");
		const command = {
			kind: "enroll",
			target: "work",
			contract: "v2",
			expectedRevision: 0,
		};
		const native = new Set<string>();
		await expect(
			owner.execute(command, {
				capture: async () => "100-0",
				apply: async (intent) => {
					native.add(intent);
					throw new Error("reply lost");
				},
				reconcile: async () => {
					throw new Error("no prior submission");
				},
			}),
		).rejects.toThrow("reply lost");
		const restarted = DeploymentJournal.open(path, "jobs");
		expect(restarted.status().pending).toMatchObject({
			...command,
			intent: "100-0",
		});
		await expect(
			restarted.execute(
				{ ...command, target: "another" },
				{
					capture: async () => "105-0",
					apply: async () => "",
					reconcile: async () => "",
				},
			),
		).rejects.toThrow(/pending/);
		const receipt = await restarted.execute(command, {
			capture: async () => {
				throw new Error("tail moved to 105");
			},
			apply: async () => {
				throw new Error("unguarded second submission");
			},
			reconcile: async (intent) => {
				expect(native.has(intent)).toBe(true);
				return intent;
			},
		});
		expect(receipt).toBe("100-0");
		expect(restarted.receipt("enroll", "work")).toBe("100-0");
		expect(restarted.status().revision).toBe(1);
		expect(restarted.status().pending).toBeUndefined();
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
