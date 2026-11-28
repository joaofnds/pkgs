import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import {
	type RedisPressureGenerationWitness,
	type RedisPressureRetirementFence,
	retirePendingRedisPressure,
} from "../src/operator";
import { resolveReclaim } from "../src/options";
import { RedisRegistration } from "../src/redis-registration";

async function interruptPressureCommand(path: string) {
	const journal = DeploymentJournal.create(path, "jobs");
	const manifest = new TopologyManifest({
		generation: "blue",
		topics: [{ name: "jobs", subscriptions: [{ name: "worker" }] }],
	});
	const { authority } = journal.status();
	const reclaim = resolveReclaim();
	const { addresses, receipt } = new RedisRegistration(
		manifest,
		authority,
		reclaim,
	);
	const topic = manifest.topics[0];
	const primary = "1".repeat(40),
		replica = "2".repeat(40),
		replacement = "3".repeat(40);
	const origins = [primary, replica];
	const offline = async (): Promise<never> => {
		throw new Error("controller interrupted");
	};

	// Reopen the journal format written by the original pressure controller after it
	// persisted its intent. Its client and the original replica no longer exist.
	await journal.execute(
		{
			kind: "redis.routes",
			target: manifest.generation,
			contract: JSON.stringify([
				authority,
				manifest.revision,
				reclaim.interval,
				reclaim.minIdleTime,
				reclaim.throughputThreshold,
			]),
			expectedRevision: journal.status().revision,
		},
		{
			capture: async () => manifest.generation,
			apply: async () => JSON.stringify(receipt),
			reconcile: offline,
		},
	);
	const pressure = JSON.stringify([
		authority,
		receipt.revision,
		JSON.stringify([
			["admin"],
			[
				[
					"worker",
					{
						live: [addresses.stream(topic.topic)],
						parking: [addresses.stream(topic.subscriptions[0].parking)],
					},
				],
			],
		]),
		[
			[primary, "primary", 8388608],
			[replica, "replica", 8388608],
		],
	]);
	await expect(
		journal.execute(
			{
				kind: "redis.pressure",
				target: manifest.generation,
				contract: JSON.stringify([pressure, "resume"]),
				expectedRevision: journal.status().revision,
			},
			{
				capture: async () =>
					JSON.stringify({ action: "resume", inventory: origins }),
				apply: offline,
				reconcile: offline,
			},
		),
	).rejects.toThrow("controller interrupted");
	const pending = journal.status().pending;
	if (!pending) throw new Error("expected the original pressure command");

	return { pending, manifest, receipt, authority, origins, replacement };
}

it.each(["before-reserve", "after-reserve"] as const)(
	"reconciles the witnessed pressure fleet after an interrupted controller at %s",
	async (cut) => {
		const root = await mkdtemp(join(tmpdir(), "flume-pressure-replay-"));
		try {
			const path = join(root, "journal");
			const fresh = () => DeploymentJournal.open(path, "jobs");
			const { pending, manifest, receipt, authority, origins, replacement } =
				await interruptPressureCommand(path);
			const fleet = [...origins, replacement];
			let interrupted = false;

			let enumeration = 0;
			let held: {
				operationId: string;
				reservation: string;
				inventoryReference: string;
			} | null = null;
			const reserved: string[] = [];
			const withdrawn: string[] = [];
			const fence: RedisPressureRetirementFence = {
				async inventory() {
					enumeration++;
					return {
						runIds: enumeration === 1 ? origins : fleet,
						reference: `inventory-read-${enumeration}`,
					};
				},
				async witness() {
					return {
						generation: manifest.generation,
						authority,
						reference: "independent-witness",
						held,
						runIds: fleet,
						eligibleRunIds: fleet.filter((id) => id !== origins[1]),
					};
				},
				async reserve(command, inventory) {
					if (held) return held.reservation;
					if (!interrupted && cut === "before-reserve") {
						interrupted = true;
						throw new Error("reservation reply lost");
					}
					held = {
						operationId: command.operationId,
						reservation: "incident-hold",
						inventoryReference: inventory.reference,
					};
					reserved.push(inventory.reference);
					if (!interrupted && cut === "after-reserve") {
						interrupted = true;
						throw new Error("reservation reply lost");
					}
					return held.reservation;
				},
				async retire(command, inventory, reservation) {
					if (
						held?.operationId !== command.operationId ||
						held.inventoryReference !== inventory.reference ||
						held.reservation !== reservation
					)
						throw new Error("withdrawal differs from independent reservation");
					withdrawn.push(inventory.reference);
				},
				async verify(command, inventory, reservation) {
					if (!withdrawn.includes(inventory.reference))
						throw new Error("no matching withdrawal");
					return {
						operationId: command.operationId,
						reservation,
						runIds: fleet,
						commands: "retired-clients",
						ingress: "closed-ingress",
					};
				},
			};
			const recover = () =>
				retirePendingRedisPressure(
					fresh(),
					manifest,
					receipt,
					pending.operationId,
					fence,
				);

			await expect(recover()).rejects.toThrow();
			expect(held).toBeNull();
			await expect(recover()).rejects.toThrow("reservation reply lost");
			expect(withdrawn).toEqual([]);
			expect(fresh().status().pending?.operationId).toBe(pending.operationId);

			if (cut === "before-reserve") fleet.push("4".repeat(40));
			const recovered = await recover();
			expect(reserved).toHaveLength(1);
			expect(recovered.inventory.runIds).toEqual(fleet);
			expect(recovered.outcome).toBe("unknown");
			expect(recovered.inventory.reference).toBe(reserved[0]);
			expect(recovered.witness.held?.reservation).toBe("incident-hold");
			expect(fresh().status().pending).toBeUndefined();
			expect(await recover()).toEqual(recovered);
			expect(withdrawn).toEqual(reserved);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

it("leaves the original command pending if the reservation changes while physical closure is being verified", async () => {
	const root = await mkdtemp(join(tmpdir(), "flume-pressure-transfer-"));
	try {
		const path = join(root, "journal");
		const { manifest, receipt, authority, pending, origins } =
			await interruptPressureCommand(path);
		const inventory = { reference: "inventory", runIds: origins };
		let held: RedisPressureGenerationWitness["held"] = null;
		const proofStarted = Promise.withResolvers<void>();
		const releaseProof = Promise.withResolvers<void>();
		const fence: RedisPressureRetirementFence = {
			async inventory() {
				return inventory;
			},
			async witness() {
				return {
					authority,
					generation: manifest.generation,
					runIds: origins,
					eligibleRunIds: origins,
					held,
					reference: "independent-control",
				};
			},
			async reserve(command) {
				held = {
					operationId: command.operationId,
					inventoryReference: inventory.reference,
					reservation: "predecessor",
				};
				return held.reservation;
			},
			async retire() {},
			async verify(command, fleet, reservation) {
				proofStarted.resolve();
				await releaseProof.promise;
				return {
					operationId: command.operationId,
					runIds: fleet.runIds,
					reservation,
					ingress: "closed",
					commands: "retired",
				};
			},
		};
		const reopen = () => DeploymentJournal.open(path, "jobs");
		const recovery = retirePendingRedisPressure(
			reopen(),
			manifest,
			receipt,
			pending.operationId,
			fence,
		);
		try {
			await Promise.race([proofStarted.promise, recovery]);
			held = {
				operationId: pending.operationId,
				inventoryReference: inventory.reference,
				reservation: "successor",
			};
		} finally {
			releaseProof.resolve();
		}
		await expect(recovery).rejects.toMatchObject({
			reason: "refused",
			cause: { message: expect.stringContaining("reservation") },
		});
		expect(reopen().status().pending?.operationId).toBe(pending.operationId);
		expect(
			reopen().receipt("redis.pressure", manifest.generation),
		).toBeUndefined();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
