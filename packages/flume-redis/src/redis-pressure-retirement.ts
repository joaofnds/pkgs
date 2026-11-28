import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { ReclaimOptions, resolveReclaim } from "./options";
import {
	drift,
	RedisRegistration,
	RedisTopologyReceipt,
	sameReceipt,
} from "./redis-registration";

export interface PendingRedisPressure {
	readonly operationId: string;
	readonly registration: RedisTopologyReceipt;
	readonly action: "pause" | "resume";
	readonly expectedRevision: number;
	readonly originalRunIds: readonly string[];
}
export interface RedisPressureInventory {
	/** Original processes (including permanently excluded ones) and every eligible replacement. */
	readonly runIds: readonly string[];
	readonly reference: string;
}
export const maxRedisPressureFleet = 64;
export interface RedisPressureFenceProof {
	readonly operationId: string;
	readonly reservation: string;
	readonly runIds: readonly string[];
	readonly ingress: string;
	readonly commands: string;
}
export interface RedisPressureGenerationWitness {
	/** Current eligible processes; the full runIds also includes excluded originals. */
	readonly eligibleRunIds: readonly string[];
	readonly authority: string;
	readonly generation: string;
	readonly runIds: readonly string[];
	readonly reference: string;
	readonly held: {
		readonly inventoryReference: string;
		readonly operationId: string;
		readonly reservation: string;
	} | null;
}
/** The infrastructure owner prevents additions to the eligible fleet until cutover.
 * All references resolve to durable evidence held outside this journal. */
export interface RedisPressureRetirementFence {
	readonly timeoutMs?: number;
	inventory(
		command: PendingRedisPressure,
		signal: AbortSignal,
	): Promise<RedisPressureInventory>;
	/** Atomically compare the independently witnessed version, authority and inventory, then durably
	 * reserve them for this incident. Return the same opaque reservation on replay.
	 * Hold exclusion across worker death until the verified successor cutover takes ownership. */
	reserve(
		command: PendingRedisPressure,
		inventory: RedisPressureInventory,
		witness: RedisPressureGenerationWitness,
	): Promise<string>;
	/** Idempotently revoke submitting credentials and retire accepted commands on every ingress.
	 * Each mutation must be conditional on the still-held reservation, including delayed requests. */
	retire(
		command: PendingRedisPressure,
		inventory: RedisPressureInventory,
		reservation: string,
	): Promise<void>;
	verify(
		command: PendingRedisPressure,
		inventory: RedisPressureInventory,
		reservation: string,
		signal: AbortSignal,
	): Promise<RedisPressureFenceProof>;
	/** Read the independent deployment witness for current authority, generation and complete inventory. */
	witness(
		command: PendingRedisPressure,
		signal: AbortSignal,
	): Promise<RedisPressureGenerationWitness>;
}
export interface RetiredRedisPressure {
	readonly command: PendingRedisPressure;
	readonly outcome: "unknown";
	readonly inventory: RedisPressureInventory;
	readonly fence: RedisPressureFenceProof;
	readonly witness: RedisPressureGenerationWitness;
}

function reference(value: string): string {
	if (
		typeof value !== "string" ||
		!value.trim().length ||
		Buffer.byteLength(value) > 8192
	)
		throw drift("durable pressure incident evidence");
	return value;
}
function runIds(
	ids: readonly string[],
	minimum = 1,
	maximum = 2 * maxRedisPressureFleet,
): readonly string[] {
	if (
		!Array.isArray(ids) ||
		ids.length < minimum ||
		ids.length > maximum ||
		ids.some(
			(value) => typeof value !== "string" || !/^[a-f0-9]{40}$/.test(value),
		) ||
		new Set(ids).size !== ids.length
	)
		throw drift("distinct bounded native pressure process identities");
	return Object.freeze([...ids].sort());
}
export function snapshotPressureInventory(
	input: RedisPressureInventory,
	origins: readonly string[],
	eligible: readonly string[],
): RedisPressureInventory {
	const ids = runIds(input.runIds);
	const union = [
		...new Set([
			...runIds(origins, 1, maxRedisPressureFleet),
			...runIds(eligible, 0, maxRedisPressureFleet),
		]),
	].sort();
	if (JSON.stringify(ids) !== JSON.stringify(union))
		throw drift("exact original and eligible pressure process inventory");
	return Object.freeze({ runIds: ids, reference: reference(input.reference) });
}
const phase = "retire-pressure";

export async function retirePendingRedisPressure(
	journal: DeploymentJournal,
	manifest: TopologyManifest,
	receipt: RedisTopologyReceipt,
	operationId: string,
	domain: RedisPressureRetirementFence,
	reclaim?: Partial<ReclaimOptions>,
): Promise<RetiredRedisPressure> {
	const registration = RedisRegistration.bind(
		manifest,
		receipt,
		resolveReclaim(reclaim),
	).receipt;
	const kind = "redis.pressure",
		target = registration.generation;
	const status = journal.status(),
		route = journal.receipt("redis.routes", target);
	if (
		status.authority !== registration.authority ||
		!route ||
		!sameReceipt(registration, JSON.parse(route))
	)
		throw drift("journal-bound pressure retirement authority");
	const saved = journal.receipt(kind, target);
	if (saved) {
		const prior = JSON.parse(saved);
		if (
			sameReceipt(registration, prior.retirement?.command.registration) &&
			prior.retirement?.command.operationId === operationId
		)
			return prior.retirement;
	}
	const pending = status.pending;
	if (
		!pending ||
		pending.kind !== kind ||
		pending.target !== target ||
		pending.operationId !== operationId
	)
		throw drift("exact pending Redis pressure operation");
	const { action, inventory: original } = JSON.parse(pending.intent);
	const [contract, requestedAction] = JSON.parse(pending.contract);
	const [authority, revision, , members] = JSON.parse(contract);
	if (
		authority !== registration.authority ||
		revision !== registration.revision ||
		!Array.isArray(members) ||
		members.length > maxRedisPressureFleet
	)
		throw drift("registered pressure command inventory");
	const origins = runIds(members.map((row) => row[0]));
	if (
		(action !== "pause" && action !== "resume") ||
		requestedAction !== action ||
		JSON.stringify(original) !== JSON.stringify(origins)
	)
		throw drift("original pressure contract or inventory");
	const command: PendingRedisPressure = Object.freeze({
		operationId,
		registration,
		action,
		expectedRevision: pending.expectedRevision,
		originalRunIds: runIds(origins),
	});
	const read = journal.settlementEvidenceReads(domain).budget();
	const result = await journal.execute(pending, {
		capture: async () => {
			throw drift("retirement requires an already pending pressure operation");
		},
		apply: async () => {
			throw drift("retirement cannot submit a pressure action");
		},
		reconcile: async (intent, id, checkpoint) => {
			if (intent !== pending.intent || id !== operationId)
				throw drift("pressure operation changed before retirement");
			const current = checkpoint.saved;
			const progress =
				current === undefined || current === "rollback-resume"
					? { phase, operationId }
					: JSON.parse(current);
			if (progress.phase !== phase || progress.operationId !== operationId)
				throw drift("pressure incident checkpoint");
			if (current === undefined || current === "rollback-resume")
				checkpoint.save(JSON.stringify(progress));
			const observe = async (): Promise<RedisPressureGenerationWitness> => {
				const observed = await read((signal) =>
					domain.witness(command, signal),
				);
				const held =
					observed.held === null
						? null
						: Object.freeze({
								operationId: observed.held.operationId,
								inventoryReference: reference(observed.held.inventoryReference),
								reservation: reference(observed.held.reservation),
							});
				if (
					observed.authority !== registration.authority ||
					observed.generation !== target ||
					(held !== null && held.operationId !== operationId)
				)
					throw drift("independent generation and pressure operation");
				return Object.freeze({
					authority: observed.authority,
					generation: observed.generation,
					runIds: runIds(observed.runIds),
					eligibleRunIds: runIds(
						observed.eligibleRunIds,
						0,
						maxRedisPressureFleet,
					),
					reference: reference(observed.reference),
					held,
				});
			};
			const before = await observe();
			const reserved =
				before.held !== null || progress.reservation !== undefined;
			const eligible = reserved
				? runIds(progress.eligibleRunIds, 0, maxRedisPressureFleet)
				: before.eligibleRunIds;
			const inventory = snapshotPressureInventory(
				reserved && progress.inventory
					? progress.inventory
					: await read((signal) => domain.inventory(command, signal)),
				command.originalRunIds,
				eligible,
			);
			const verifyWitness = (
				witness: RedisPressureGenerationWitness,
				required?: string,
			) => {
				if (
					JSON.stringify(witness.runIds) !== JSON.stringify(inventory.runIds) ||
					JSON.stringify(witness.eligibleRunIds) !== JSON.stringify(eligible) ||
					(witness.held !== null &&
						witness.held.inventoryReference !== inventory.reference) ||
					(required !== undefined && witness.held?.reservation !== required)
				)
					throw drift(
						"independent complete inventory and pressure reservation",
					);
				return witness;
			};
			verifyWitness(before, progress.reservation);
			// Persist the verified reference before the external reservation can commit without returning a reply.
			if (progress.reservation === undefined)
				checkpoint.save(
					JSON.stringify({
						phase,
						operationId,
						inventory,
						eligibleRunIds: eligible,
					}),
				);
			const reservation =
				before.held?.reservation ??
				reference(await domain.reserve(command, inventory, before));
			verifyWitness(await observe(), reservation);
			if (progress.reservation === undefined)
				checkpoint.save(
					JSON.stringify({
						phase,
						operationId,
						inventory,
						eligibleRunIds: eligible,
						reservation,
					}),
				);
			await domain.retire(command, inventory, reservation);
			const proved = await read((signal) =>
				domain.verify(command, inventory, reservation, signal),
			);
			const fence = {
				operationId: proved.operationId,
				reservation: proved.reservation,
				runIds: runIds(proved.runIds),
				ingress: reference(proved.ingress),
				commands: reference(proved.commands),
			};
			if (
				fence.operationId !== operationId ||
				fence.reservation !== reservation ||
				JSON.stringify(fence.runIds) !== JSON.stringify(inventory.runIds)
			)
				throw drift(
					"pressure fence for the exact operation, reservation and fleet",
				);
			const witness = verifyWitness(await observe(), reservation);
			const retirement: RetiredRedisPressure = {
				command,
				outcome: "unknown",
				inventory,
				fence,
				witness,
			};
			return JSON.stringify({ state: "retired", contract, retirement });
		},
	});
	const completed = JSON.parse(result);
	if (completed.retirement?.command.operationId !== operationId)
		throw drift("pressure command completed before retirement");
	return completed.retirement;
}
