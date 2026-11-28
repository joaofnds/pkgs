import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateAddressPart } from "../domain/address-part";
import { snapshotFence } from "./endpoint-fence";
import { stageJournal } from "./journal-staging";
import {
	PendingRetention,
	RetentionRequestFence,
	RetiredRetention,
} from "./retention-incident";
import { SettlementEvidenceReads } from "./settlement-evidence-reads";

export interface TopologyCommand {
	readonly kind: string;
	readonly target: string;
	readonly contract: string;
	readonly expectedRevision: number;
}

export interface OperationCheckpoint {
	readonly saved: string | undefined;
	save(evidence: string): void;
}

export interface TopologyEffect {
	/** Capture the exact broker frontier or target without mutating it. */
	capture(operationId: string): Promise<string>;
	apply(
		intent: string,
		operationId: string,
		checkpoint: OperationCheckpoint,
	): Promise<string>;
	/** Prove completion, or retire the earlier request before safely retrying. */
	reconcile(
		intent: string,
		operationId: string,
		checkpoint: OperationCheckpoint,
	): Promise<string>;
}

const maxRecordBytes = 1024 * 1024;

function record(value: string, field: string): string {
	if (
		typeof value !== "string" ||
		!value.isWellFormed() ||
		Buffer.byteLength(value) > maxRecordBytes
	) {
		throw new Error(`invalid topology ${field}: expected text within one MiB`);
	}
	return value;
}

function requestId(deployment: string, command: TopologyCommand): string {
	const { kind, target, contract, expectedRevision } = command;
	validateAddressPart(kind, "operation.kind");
	record(target, "target");
	record(contract, "contract");
	if (
		!target ||
		!contract ||
		!Number.isSafeInteger(expectedRevision) ||
		expectedRevision < 0 ||
		expectedRevision >= Number.MAX_SAFE_INTEGER
	) {
		throw new Error("invalid topology command target, contract or revision");
	}
	return createHash("sha256")
		.update(
			JSON.stringify([deployment, kind, target, contract, expectedRevision]),
		)
		.digest("hex");
}

function writeLock(db: DatabaseSync): void {
	try {
		db.exec("BEGIN IMMEDIATE");
	} catch (cause) {
		if (
			typeof cause === "object" &&
			cause &&
			"errcode" in cause &&
			cause.errcode === 5
		)
			throw new Error("another topology operator is active", { cause });
		throw cause;
	}
}

interface Head {
	deployment: string;
	authority: string;
	revision: number;
	last: string | null;
	result: string | null;
	pending: string | null;
	kind: string | null;
	target: string | null;
	contract: string | null;
	intent: string | null;
	checkpoint: string | null;
}

function head(db: DatabaseSync, deployment: string): Head {
	const row = db
		.prepare(
			"SELECT deployment, authority, revision, last, result, pending, kind, target, contract, intent, checkpoint FROM head WHERE singleton = 1",
		)
		.get();
	if (row?.deployment !== deployment)
		throw new Error("deployment journal belongs to another authority");
	if (
		typeof row.authority !== "string" ||
		typeof row.revision !== "number" ||
		!Number.isSafeInteger(row.revision)
	)
		throw new Error("invalid deployment journal head");

	const text = (name: string) => {
		const value = row[name];
		if (value === null || typeof value === "string") return value;
		throw new Error(`invalid deployment journal field ${name}`);
	};
	return {
		deployment,
		authority: row.authority,
		revision: row.revision,
		last: text("last"),
		result: text("result"),
		pending: text("pending"),
		kind: text("kind"),
		target: text("target"),
		contract: text("contract"),
		intent: text("intent"),
		checkpoint: text("checkpoint"),
	};
}

export class DeploymentJournal {
	private constructor(
		private readonly directory: string,
		readonly deployment: string,
	) {}

	static create(directory: string, deployment: string): DeploymentJournal {
		validateAddressPart(deployment, "deployment");
		const parent = realpathSync(dirname(directory));
		const destination = join(parent, basename(directory));
		if (existsSync(destination))
			throw new Error("deployment journal directory already exists");
		const staging = stageJournal(destination);
		try {
			const owner = new DeploymentJournal(staging, deployment);
			owner.initialize(destination);
			renameSync(staging, destination);
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			throw error;
		}
		return DeploymentJournal.open(destination, deployment);
	}

	private initialize(destination: string): void {
		const deployment = this.deployment;
		const authority = randomUUID();
		using evidence = new DatabaseSync(join(this.directory, "evidence.sqlite"));
		evidence.exec(
			"CREATE TABLE reader (singleton INTEGER PRIMARY KEY CHECK(singleton = 1)) STRICT; INSERT INTO reader VALUES(1)",
		);
		const db = new DatabaseSync(this.path("state"));
		try {
			db.exec(`PRAGMA synchronous = FULL;
				CREATE TABLE head (
					singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
					deployment TEXT NOT NULL,
					authority TEXT NOT NULL,
					revision INTEGER NOT NULL CHECK(revision >= 0),
					last TEXT, result TEXT, pending TEXT, kind TEXT, target TEXT, contract TEXT, intent TEXT, checkpoint TEXT,
					CHECK (pending IS NOT NULL OR checkpoint IS NULL),
					CHECK ((last IS NULL) = (result IS NULL)),
					CHECK ((pending IS NULL) = (intent IS NULL)),
					CHECK ((pending IS NULL) = (kind IS NULL)),
					CHECK ((pending IS NULL) = (target IS NULL)),
					CHECK ((pending IS NULL) = (contract IS NULL))
				) STRICT;
				CREATE TABLE receipts (
					kind TEXT NOT NULL, target TEXT NOT NULL, contract TEXT NOT NULL, result TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE,
					PRIMARY KEY (kind, target)
				) STRICT;
				CREATE TABLE retention_incidents (
					operation TEXT PRIMARY KEY, inventory TEXT NOT NULL, result TEXT
				) STRICT`);
			db.prepare(
				"INSERT INTO head(singleton, deployment, authority, revision) VALUES(1, ?, ?, 0)",
			).run(deployment, authority);
		} finally {
			db.close();
		}
		// The authority keeps this writer lock across external effects while the
		// independent state database commits the intent before submission.
		const lock = new DatabaseSync(this.path("lock"));
		try {
			lock.exec(
				"CREATE TABLE authority (id TEXT PRIMARY KEY, home TEXT NOT NULL, inode TEXT NOT NULL) STRICT",
			);
			lock
				.prepare("INSERT INTO authority VALUES (?,?,?)")
				.run(
					authority,
					destination,
					String(statSync(this.path("lock"), { bigint: true }).ino),
				);
		} finally {
			lock.close();
		}
	}

	static open(directory: string, deployment: string): DeploymentJournal {
		validateAddressPart(deployment, "deployment");
		const owner = new DeploymentJournal(realpathSync(directory), deployment);
		const { authority } = owner.status();
		using lock = owner.openDatabase("lock", true);
		owner.verifyLock(lock, authority);
		return owner;
	}

	settlementEvidenceReads(options?: {
		readonly timeoutMs?: number;
	}): SettlementEvidenceReads {
		return new SettlementEvidenceReads(this.directory, options);
	}

	status(): {
		authority: string;
		revision: number;
		pending?: TopologyCommand & {
			operationId: string;
			intent: string;
			checkpoint?: string;
		};
	} {
		const db = this.openDatabase("state", true);
		try {
			const {
				authority,
				revision,
				pending,
				kind,
				target,
				contract,
				intent,
				checkpoint,
			} = head(db, this.deployment);
			if (pending === null) return { authority, revision };
			if (
				kind === null ||
				target === null ||
				contract === null ||
				intent === null
			)
				throw new Error("incomplete pending topology command");
			return {
				authority,
				revision,
				pending: {
					operationId: pending,
					checkpoint: checkpoint ?? undefined,
					kind,
					target,
					contract,
					expectedRevision: revision,
					intent,
				},
			};
		} finally {
			db.close();
		}
	}

	/** The last completed result for this resource. It may belong to a retired generation. */
	receipt(kind: string, target: string): string | undefined {
		const db = this.openDatabase("state", true);
		try {
			head(db, this.deployment);
			const row = db
				.prepare("SELECT result FROM receipts WHERE kind = ? AND target = ?")
				.get(kind, target);
			if (!row) return undefined;
			if (typeof row.result !== "string")
				throw new Error("invalid topology receipt");
			return row.result;
		} finally {
			db.close();
		}
	}

	receiptRevision(kind: string, target: string): number | undefined {
		using db = this.openDatabase("state", true);
		head(db, this.deployment);
		const row = db
			.prepare("SELECT revision FROM receipts WHERE kind=? AND target=?")
			.get(kind, target);
		if (!row) return undefined;
		if (typeof row.revision !== "number" || !Number.isSafeInteger(row.revision))
			throw new Error("invalid topology receipt revision");
		return row.revision;
	}

	latestTarget(kind: string): string | undefined {
		using db = this.openDatabase("state", true);
		head(db, this.deployment);
		const row = db
			.prepare(
				"SELECT target FROM receipts WHERE kind = ? ORDER BY revision DESC LIMIT 1",
			)
			.get(kind);
		if (!row) return undefined;
		if (typeof row.target !== "string")
			throw new Error("invalid topology receipt target");
		return row.target;
	}

	async assertIdle(): Promise<void> {
		await this.withAuthority(async (_db, state) => {
			if (state.pending !== null)
				throw new Error("another topology operation is pending");
		});
	}

	/** Resolve an ambiguous maintenance request whose host evidence is permanently unavailable.
	 * The original intent and unknown outcome remain auditable under the original operation ID. */
	retirePendingRetention(
		operationId: string,
		domain: RetentionRequestFence,
	): Promise<RetiredRetention> {
		return this.withAuthority(async (db, state) => {
			const prior = db
				.prepare(
					"SELECT inventory,result FROM retention_incidents WHERE operation=?",
				)
				.get(operationId);
			if (typeof prior?.result === "string") return JSON.parse(prior.result);
			if (
				state.pending !== operationId ||
				(state.kind !== "redis.trim" && state.kind !== "nats.purge") ||
				state.target === null ||
				state.contract === null ||
				state.intent === null
			)
				throw new Error("no matching pending retention request");

			const command: PendingRetention = Object.freeze({
				operationId,
				authority: state.authority,
				expectedRevision: state.revision,
				kind: state.kind,
				target: state.target,
				contract: state.contract,
				intent: state.intent,
				checkpoint: state.checkpoint ?? undefined,
			});
			const inventory = snapshotFence(
				typeof prior?.inventory === "string"
					? JSON.parse(prior.inventory)
					: await domain.inventory(command),
			);
			if (!prior)
				db.prepare(
					"INSERT INTO retention_incidents(operation,inventory) VALUES(?,?)",
				).run(operationId, JSON.stringify(inventory));

			await domain.retire(command, inventory);
			const fence = snapshotFence(await domain.verify(command, inventory));
			if (
				JSON.stringify(fence.endpoints) !== JSON.stringify(inventory.endpoints)
			)
				throw new Error("retirement omitted an eligible endpoint");

			const result: RetiredRetention = {
				command,
				inventory,
				fence,
				outcome: "unknown",
			};
			db.exec("BEGIN IMMEDIATE");
			db.prepare(
				"UPDATE retention_incidents SET result=? WHERE operation=?",
			).run(JSON.stringify(result), operationId);
			db.exec(
				"UPDATE head SET revision=revision+1, last=NULL, result=NULL, pending=NULL, kind=NULL, target=NULL, contract=NULL, intent=NULL, checkpoint=NULL WHERE singleton=1",
			);
			db.exec("COMMIT");
			return result;
		});
	}

	execute(command: TopologyCommand, effect: TopologyEffect): Promise<string> {
		const request = {
			kind: command.kind,
			target: command.target,
			contract: command.contract,
			expectedRevision: command.expectedRevision,
		};
		return this.withAuthority((db, state) =>
			this.submit(db, state, request, effect),
		);
	}

	register(
		resource: Omit<TopologyCommand, "expectedRevision">,
		effect: TopologyEffect & { verify(receipt: string): Promise<void> },
	): Promise<string> {
		const { kind, target, contract } = resource;
		return this.withAuthority(async (db, state) => {
			const receipt = db
				.prepare(
					"SELECT contract,result FROM receipts WHERE kind=? AND target=?",
				)
				.get(kind, target);
			if (receipt) {
				if (receipt.contract !== contract || typeof receipt.result !== "string")
					throw new Error("registered topology contract differs");
				await effect.verify(receipt.result);
				return receipt.result;
			}
			return this.submit(
				db,
				state,
				{ kind, target, contract, expectedRevision: state.revision },
				effect,
			);
		});
	}

	private async withAuthority<T>(
		work: (db: DatabaseSync, state: Head) => Promise<T>,
	): Promise<T> {
		using lock = this.openDatabase("lock", false);
		writeLock(lock);

		using db = this.openDatabase("state", false);
		db.exec("PRAGMA synchronous = FULL");
		const state = head(db, this.deployment);
		this.verifyLock(lock, state.authority);
		return await work(db, state);
	}

	private async submit(
		db: DatabaseSync,
		state: Head,
		request: TopologyCommand,
		effect: TopologyEffect,
	): Promise<string> {
		const id = requestId(state.authority, request);
		if (state.pending !== null && state.pending !== id)
			throw new Error("another topology operation is pending");
		if (
			state.pending === id &&
			db.prepare("SELECT 1 FROM retention_incidents WHERE operation=?").get(id)
		)
			throw new Error("retention request is under physical retirement");
		if (state.last === id && state.result !== null) return state.result;
		if (state.revision !== request.expectedRevision)
			throw new Error("stale topology revision");
		let saved = state.checkpoint ?? undefined;
		const checkpoint: OperationCheckpoint = Object.freeze({
			get saved() {
				return saved;
			},
			save(evidence: string) {
				const value = record(evidence, "checkpoint");
				const result = db
					.prepare(
						"UPDATE head SET checkpoint = ? WHERE singleton = 1 AND pending = ?",
					)
					.run(value, id);
				if (result.changes !== 1)
					throw new Error("topology operation is no longer pending");
				saved = value;
			},
		});
		let result: string;
		if (state.intent === null) {
			const intent = record(await effect.capture(id), "intent");
			db.prepare(
				"UPDATE head SET pending = ?, kind = ?, target = ?, contract = ?, intent = ? WHERE singleton = 1",
			).run(id, request.kind, request.target, request.contract, intent);
			result = await effect.apply(intent, id, checkpoint);
		} else {
			result = await effect.reconcile(state.intent, id, checkpoint);
		}
		record(result, "receipt");
		db.exec("BEGIN IMMEDIATE");
		db.prepare(
			"INSERT INTO receipts(kind,target,contract,result,revision) VALUES(?,?,?,?,?) ON CONFLICT(kind,target) DO UPDATE SET contract = excluded.contract, result = excluded.result, revision = excluded.revision",
		).run(
			request.kind,
			request.target,
			request.contract,
			result,
			state.revision + 1,
		);
		db.prepare(
			"UPDATE head SET revision = revision + 1, last = ?, result = ?, pending = NULL, kind = NULL, target = NULL, contract = NULL, intent = NULL, checkpoint = NULL WHERE singleton = 1",
		).run(id, result);
		db.exec("COMMIT");
		return result;
	}

	private verifyLock(lock: DatabaseSync, authority: string) {
		const owner = lock.prepare("SELECT id,home,inode FROM authority").get();
		if (
			owner?.id !== authority ||
			owner.home !== this.directory ||
			owner.inode !== String(statSync(this.path("lock"), { bigint: true }).ino)
		)
			throw new Error(
				"deployment lock belongs to another authority or location",
			);
	}

	private path(name: "state" | "lock"): string {
		return join(this.directory, `${name}.sqlite`);
	}

	private openDatabase(
		name: "state" | "lock",
		readOnly: boolean,
	): DatabaseSync {
		const path = this.path(name);
		if (!existsSync(path) || !statSync(path).isFile())
			throw new Error(`missing deployment ${name} database`);
		return new DatabaseSync(path, { readOnly, timeout: 0 });
	}
}
