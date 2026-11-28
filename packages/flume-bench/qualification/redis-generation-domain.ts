import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Topic, TopologyManifest } from "@joaofnds/flume";
import {
	type GenerationChange,
	type GenerationDomain,
	type GenerationFence,
	type GenerationIntent,
	type SettlementEvidenceRead,
} from "@joaofnds/flume/operator";
import {
	RedisAddresses,
	RedisTopologyAdmin,
	type RedisTopologyReceipt,
} from "@joaofnds/flume-redis";
import { createClient, RESP_TYPES } from "redis";
import {
	type ReplayRecord,
	type ReplaySnapshot,
	replayRecord,
} from "./generation-replay-coverage";
import { eventually, type LocalBrokerLab } from "./local-broker-lab";
import { type CoverageReport, HostEffects } from "./redis-generation-effects";
import { RedisGenerationWitness } from "./redis-generation-witness";
import { readJobFrame } from "./redis-job-frame";

export const generationReclaim = {
	interval: 1000,
	minIdleTime: 30000,
	throughputThreshold: 1000,
};
export const endpoints = ["primary", "replica"] as const;
export type Endpoint = (typeof endpoints)[number];
export type Generation = "blue" | "green";
export type Credentials = { username: string; password: string };
export const manifestFor = (generation: Generation) =>
	new TopologyManifest({
		generation,
		topics: [
			{
				name: "orders",
				subscriptions: [
					{ name: "billing", startFrom: "beginning", execution: { slots: 1 } },
				],
			},
		],
	});

export function physical(
	manifest: TopologyManifest,
	receipt: RedisTopologyReceipt,
	frontier: string,
) {
	const addresses = new RedisAddresses(manifest.generation);
	const member = manifest.member(new Topic("orders"), { name: "billing" });
	const stream = addresses.stream(member.topic),
		group = addresses.group(member, "");
	return {
		receipt,
		frontier,
		parking: addresses.stream(member.parking),
		replay: addresses.replay(member.parking),
		parkingState: addresses.parkingState(member.parking),
		stream,
		group,
		scope: JSON.stringify([receipt.authority, receipt.revision, stream, group]),
	};
}
export type Position = ReturnType<typeof physical>;

export function compose(
	lab: LocalBrokerLab,
	project: string,
	...args: string[]
) {
	return lab.docker(
		"compose",
		"-p",
		project,
		"-f",
		"qualification/redis-generation-compose.yaml",
		...args,
	);
}

export class Endpoints {
	private readonly addresses = new Map<Endpoint, string>();
	redis(node: Endpoint, credentials: Credentials) {
		return {
			url: `redis://${this.addresses.get(node)}`,
			...credentials,
			socket: { connectTimeout: 1200, reconnectStrategy: false as const },
		};
	}
	readonly infra: Credentials;
	readonly identities: Record<
		Generation,
		Record<"admin" | "runtime", Credentials>
	>;
	constructor(
		readonly lab: LocalBrokerLab,
		readonly project = lab.project,
		infra: Credentials = { username: "infrastructure", password: lab.password },
		identities?: Endpoints["identities"],
	) {
		this.infra = infra;
		this.identities = identities ?? {
			blue: {
				admin: { username: "blue-admin", password: randomUUID() },
				runtime: { username: "blue-runtime", password: randomUUID() },
			},
			green: {
				admin: { username: "green-admin", password: randomUUID() },
				runtime: { username: "green-runtime", password: randomUUID() },
			},
		};
	}
	async discover() {
		for (const node of endpoints) {
			const address = await compose(
				this.lab,
				this.project,
				"port",
				node,
				"6379",
			);
			assert.match(address, /^127\.0\.0\.1:\d+$/);
			this.addresses.set(node, address);
		}
	}
	async open(node: Endpoint, credentials: Credentials) {
		const client = createClient({
			url: `redis://${this.addresses.get(node)}`,
			...credentials,
			RESP: 2,
			socket: { connectTimeout: 1200, reconnectStrategy: false },
			disableOfflineQueue: true,
			commandOptions: { timeout: 3000 },
		});
		client.on("error", () => {});
		try {
			await client.connect();
			return client;
		} catch (error) {
			if (client.isOpen) client.destroy();
			throw error;
		}
	}
	async run<T>(
		node: Endpoint,
		fn: (c: Awaited<ReturnType<Endpoints["open"]>>) => Promise<T>,
		creds = this.infra,
	) {
		const c = await this.open(node, creds);
		try {
			return await fn(c);
		} finally {
			if (c.isOpen) await c.close();
		}
	}
	async denied(node: Endpoint, creds: Credentials) {
		await assert.rejects(
			this.run(node, (c) => c.ping(), creds),
			/WRONGPASS|invalid username-password pair/i,
			`credential must be denied on ${node}`,
		);
	}
	async volumeId(node: Endpoint) {
		const id = await compose(
			this.lab,
			this.project,
			"exec",
			"-T",
			node,
			"cat",
			"/data/volume-id",
		);
		assert.match(id, /^[0-9a-f-]{36}$/);
		return id;
	}
	async runId(node: Endpoint) {
		return this.run(node, async (c) => {
			const match = /^run_id:([a-f0-9]+)\r?$/m.exec(await c.info("server"));
			assert.ok(match);
			return match[1];
		});
	}
	async verifySavedRevocation(node: Endpoint, generation: Generation) {
		const { admin, runtime } = this.identities[generation];
		const saved = await compose(
			this.lab,
			this.project,
			"exec",
			"-T",
			node,
			"awk",
			"-v",
			`admin=${admin.username}`,
			"-v",
			`runtime=${runtime.username}`,
			'$1 == "user" && ($2 == admin || $2 == runtime) { n++ } END { print n+0 }',
			"/data/users.acl",
		);
		assert.equal(saved, "0", `retired credential persists on ${node}`);
	}

	async remove(node: Endpoint, ...generations: Generation[]) {
		const users = generations.flatMap((g) =>
			Object.values(this.identities[g]).map((cred) => cred.username),
		);
		await this.run(node, async (c) => {
			await c.sendCommand(["ACL", "DELUSER", ...users]);
			assert.equal(await c.sendCommand(["ACL", "SAVE"]), "OK");
		});
	}
	async enable(
		node: Endpoint,
		generation: Generation,
		role: "runtime" | "admin",
		target: Position,
	) {
		const cred = this.identities[generation][role];
		await this.run(node, async (c) => {
			const permissions =
				role === "admin"
					? [
							`~${target.stream}`,
							"+ping",
							"+xadd",
							"+xinfo|groups",
							"+xinfo|stream",
							"+xgroup",
							"+multi",
							"+exec",
						]
					: [
							new RedisAddresses(generation).aclPattern,
							"+ping",
							"+hello",
							"+client|setname",
							"+client|setinfo",
							"+get",
							"+type",
							"+xinfo|groups",
							"+xinfo|stream",
							"+multi",
							"+exec",
							"+time",
							"+xrange",
							"+watch",
							"+unwatch",
							"+acl|whoami",
							`(+hget +hmget +hset +hdel +hsetnx ~${target.parkingState})`,
							`(+get +set +del ~${target.parkingState}:attempt ~${target.parkingState}:slot:*)`,
							`(+xadd ~${target.stream} ~${target.parking})`,
							`(+xreadgroup +xack +xpending +xclaim +xautoclaim ~${target.stream} ~${target.replay})`,
						];
			await c.sendCommand([
				"ACL",
				"SETUSER",
				cred.username,
				"reset",
				"on",
				`>${cred.password}`,
				...permissions,
			]);
			assert.equal(await c.sendCommand(["ACL", "SAVE"]), "OK");
		});
	}
	async replication() {
		await eventually(async () =>
			assert.match(
				await this.run("replica", (c) => c.info("replication")),
				/master_link_status:up\b/,
			),
		);
		await eventually(() =>
			this.run("primary", async (c) => {
				assert.match(
					await c.info("replication"),
					/slave0:[^\r\n]*state=online/,
				);
				assert.deepEqual(
					await c.sendCommand(["WAITAOF", "1", "1", "500"]),
					[1, 1],
				);
			}),
		);
	}
}

const inventoryLimit = 256;

export async function pendingIds(
	client: Awaited<ReturnType<Endpoints["open"]>>,
	stream: string,
	group: string,
	count: number,
) {
	assert.ok(
		count <= inventoryLimit,
		"generation coverage unknown: pending inventory exceeds local limit",
	);
	const ids: string[] = [];
	let start = "-";
	while (ids.length < count) {
		const page = await client.xPendingRange(
			stream,
			group,
			start,
			"+",
			Math.min(16, count - ids.length),
		);
		assert.ok(
			page.length,
			"generation coverage unknown: pending inventory changed",
		);
		ids.push(...page.map((row) => row.id));
		start = `(${ids[ids.length - 1]}`;
	}
	assert.equal(
		(await client.xPendingRange(stream, group, start, "+", 1)).length,
		0,
		"generation coverage unknown: extra pending entry",
	);
	return ids;
}

export async function storedJobs(
	client: Awaited<ReturnType<Endpoints["open"]>>,
	stream: string,
) {
	const rows = await client
		.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
		.xRange(stream, "-", "+", { COUNT: inventoryLimit + 1 });
	assert.ok(
		rows && rows.length <= inventoryLimit,
		"generation coverage unknown: retained inventory exceeds local limit",
	);
	return rows.map(
		(row) =>
			[String(row.id), readJobFrame(Buffer.from(row.message.payload))] as const,
	);
}

export class RedisGenerationDomain implements GenerationDomain {
	readonly endpoints = endpoints;
	readonly witness: RedisGenerationWitness;
	interruptWithdrawal?: () => never;
	interruptAdmission?: () => never;
	observation?: CoverageReport;
	constructor(
		private readonly servers: Endpoints,
		private readonly effects: HostEffects,
		private readonly positions: Record<Generation, Position>,
		private readonly volumes: Record<Endpoint, string>,
	) {
		this.witness = new RedisGenerationWitness(servers);
	}
	reserve(intent: GenerationIntent, attempt: string) {
		return this.witness.reserve(intent, attempt);
	}
	commit(intent: GenerationIntent, attempt: string) {
		return this.witness.commit(intent, attempt);
	}
	async verifyActive(intent: GenerationIntent) {
		await this.verifyAuthority(intent.authority);
		return this.witness.verifyActive(intent);
	}
	async verifyAuthority(authority: string) {
		await this.witness.observe(authority);
		for (const node of endpoints) {
			assert.equal(
				await this.servers.volumeId(node),
				this.volumes[node],
				"Redis volume identity changed",
			);
			await this.servers.run(node, async (client) => {
				for (const generation of ["blue", "green"] as const) {
					const { receipt, frontier } = this.positions[generation];
					assert.equal(
						receipt.authority,
						authority,
						"Redis deployment authority differs",
					);
					const manifest = manifestFor(generation),
						admin = new RedisTopologyAdmin(
							client,
							manifest,
							authority,
							generationReclaim,
						);
					await admin.verifyRoutes(receipt);
					await admin.verifyEnrollment(
						manifest.member(new Topic("orders"), { name: "billing" }),
						frontier,
					);
				}
			});
		}
	}
	async contain(intent: GenerationIntent) {
		const generations = new Set(
			[intent.from, intent.to]
				.filter((g): g is string => g !== null)
				.map((g) => this.generation(g)),
		);
		const results = await Promise.allSettled(
			endpoints.map(async (node) => {
				await this.servers.remove(node, ...generations);
				for (const g of generations) {
					for (const cred of Object.values(this.servers.identities[g]))
						await this.servers.denied(node, cred);
					await this.servers.verifySavedRevocation(node, g);
				}
			}),
		);
		const failures = results.flatMap((r) =>
			r.status === "rejected" ? [r.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(
				failures,
				"Redis generation containment incomplete",
			);
	}
	async inventory(change: GenerationChange) {
		const processIds = Object.fromEntries(
			await Promise.all(
				endpoints.map(async (node) => [node, await this.servers.runId(node)]),
			),
		);
		return JSON.stringify({
			processIds,
			predecessor: change.from === null ? null : this.position(change.from),
			successor: this.position(change.to),
		});
	}
	private generation(name: string): Generation {
		assert.ok(name === "blue" || name === "green");
		return name;
	}
	private position(generation: string) {
		return this.positions[this.generation(generation)];
	}

	async withdraw(intent: GenerationIntent): Promise<GenerationFence> {
		if (intent.from !== null) {
			assert.deepEqual(
				JSON.parse(intent.inventory).predecessor,
				this.position(intent.from),
			);
			for (const node of endpoints) {
				await this.servers.remove(node, this.generation(intent.from));
				if (
					(await this.servers.runId(node)) ===
					JSON.parse(intent.inventory).processIds[node]
				) {
					await compose(
						this.servers.lab,
						this.servers.project,
						"restart",
						"-t",
						"1",
						node,
					);
					await this.servers.discover();
					await eventually(async () =>
						assert.notEqual(
							await this.servers.runId(node),
							JSON.parse(intent.inventory).processIds[node],
						),
					);
				}
				this.interruptWithdrawal?.();
			}
			await this.servers.replication();
		}
		const receipt = JSON.stringify({
			operation: intent.operationId,
			processIds: Object.fromEntries(
				await Promise.all(
					endpoints.map(async (node) => [node, await this.servers.runId(node)]),
				),
			),
		});
		return { endpoints, receipt };
	}
	async verifyFence(intent: GenerationIntent, fence: GenerationFence) {
		const receipt = JSON.parse(fence.receipt);
		assert.equal(receipt.operation, intent.operationId);
		assert.deepEqual(fence.endpoints, [...endpoints]);
		if (intent.from === null) return;
		for (const node of endpoints) {
			assert.notEqual(
				receipt.processIds[node],
				JSON.parse(intent.inventory).processIds[node],
			);
			assert.notEqual(
				await this.servers.runId(node),
				JSON.parse(intent.inventory).processIds[node],
				"original Redis process is still serving",
			);
			assert.equal(
				await this.servers.volumeId(node),
				this.volumes[node],
				"Redis volume identity changed",
			);
			for (const cred of Object.values(
				this.servers.identities[this.generation(intent.from)],
			))
				await this.servers.denied(node, cred);
			await this.servers.verifySavedRevocation(
				node,
				this.generation(intent.from),
			);
		}
	}
	private async snapshot(from: string) {
		const { scope, group, stream } = this.position(from);
		const view = async (node: Endpoint) =>
			this.servers.run(node, async (c) => {
				const native = await c.xInfoGroups(stream);
				const found = native.find((row) => row.name === group);
				assert.ok(found, "entitled group disappeared");
				const entries = await storedJobs(c, stream);
				const pending = await pendingIds(c, stream, group, found.pending);
				const unread = (
					await c.xRange(stream, `(${found["last-delivered-id"]}`, "+", {
						COUNT: inventoryLimit + 1,
					})
				)?.map((row) => row.id);
				assert.ok(
					unread && unread.length <= inventoryLimit,
					"generation coverage unknown: unread inventory exceeds local limit",
				);
				return { entries, pending, unread };
			});
		const primary = await view("primary"),
			replica = await view("replica");
		assert.deepEqual(replica, primary);
		return this.effects.classify(
			scope,
			new Map(primary.entries),
			primary.pending,
			primary.unread,
		);
	}
	private async replaySnapshot(
		generation: string,
		saved?: ReplayRecord[],
	): Promise<ReplaySnapshot> {
		const { replay, group } = this.position(generation);
		const view = (node: Endpoint) =>
			this.servers.run(node, async (c) => {
				const binary = c.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
				const range = (start: string, end: string) =>
					binary.sendCommand<[Buffer, Buffer[]][]>([
						"XRANGE",
						replay,
						start,
						end,
						"COUNT",
						String(inventoryLimit + 1),
					]);
				const rows = saved
					? (
							await Promise.all(
								saved.map((row) => range(row.position, row.position)),
							)
						).flat()
					: await range("-", "+");
				assert.ok(
					rows.length <= inventoryLimit,
					"generation coverage unknown: replay inventory exceeds local limit",
				);
				const records = rows.map(([id, fields]) => {
					assert.equal(
						fields.length,
						4,
						"generation coverage unknown: unexpected Redis replay fields",
					);
					const payload = fields[0].equals(Buffer.from("payload")) ? 0 : 2;
					assert.deepEqual(
						[String(fields[payload]), String(fields[2 - payload])],
						["payload", "replayId"],
					);
					return replayRecord(
						replay,
						group,
						String(id),
						String(fields[3 - payload]),
						fields[payload + 1],
					);
				});

				if (saved) {
					assert.deepEqual(
						records,
						saved,
						"saved Redis replay evidence differs",
					);
					return { records, pending: 0, unread: 0 };
				}
				this.effects.replayReceipts.requireRetained(replay, group, records);
				const groups = await c.xInfoGroups(replay);
				const member = groups.find((row) => row.name === group);
				assert.ok(member, "replay entitlement disappeared");
				const pending = await pendingIds(c, replay, group, member.pending);
				const positions = new Set(records.map((row) => row.position));
				assert.ok(
					pending.every((p) => positions.has(p)),
					"generation coverage unknown: pending replay bytes missing",
				);
				assert.ok(
					typeof member.lag === "number" &&
						member.lag >= 0 &&
						member.lag + pending.length <= records.length,
					"generation coverage unknown: replay cursor",
				);
				return { records, pending: pending.length, unread: member.lag };
			});
		const primary = await view("primary");
		assert.deepEqual(await view("replica"), primary);
		return primary;
	}
	private uncoveredReplays(generation: string, snapshot: ReplaySnapshot) {
		const { scope } = this.position(generation);
		return snapshot.records.filter(
			(row) =>
				!this.effects.replayReceipts.has(row) ||
				!this.effects.hasReplayEffect(scope, row),
		);
	}
	private async measure(intent: GenerationIntent): Promise<CoverageReport> {
		const predecessor =
			intent.from === null ? null : await this.replaySnapshot(intent.from);
		const successor = await this.replaySnapshot(intent.to);
		const report = {
			replay: {
				predecessor,
				successor,
				uncovered: [
					...(intent.from && predecessor
						? this.uncoveredReplays(intent.from, predecessor)
						: []),
					...this.uncoveredReplays(intent.to, successor),
				],
			},

			predecessor:
				intent.from === null ? null : await this.snapshot(intent.from),
			successor: await this.snapshot(intent.to),
		};
		return report;
	}
	async reconcile(
		intent: GenerationIntent,
		_fence: GenerationFence,
		read: SettlementEvidenceRead,
	) {
		const report = await read(() => this.measure(intent));
		this.observation = report;
		return this.effects.save(report);
	}
	async verifyCoverage(
		intent: GenerationIntent,
		_fence: GenerationFence,
		report: string,
	) {
		const head = await this.witness.observe(intent.authority);
		if (
			head.active?.operationId === intent.operationId &&
			head.pending === null
		) {
			const saved = this.effects.read(report);
			if (intent.from !== null) {
				const predecessor = await this.snapshot(intent.from);
				assert.equal(
					predecessor.status,
					"complete",
					"retired generation coverage expired",
				);
				assert.deepEqual(predecessor.covered, saved.predecessor?.covered);
			}
			for (const [generation, cut] of [
				[intent.from, saved.replay.predecessor],
				[intent.to, saved.replay.successor],
			] as const) {
				if (generation && cut) {
					const retained = await this.replaySnapshot(generation, cut.records);
					assert.deepEqual(
						this.uncoveredReplays(generation, retained),
						[],
						"saved Redis replay effect proof expired",
					);
				}
			}
			this.effects.verifyCovered(
				this.position(intent.to).scope,
				saved.successor.covered,
			);
			return;
		}
		const current = await this.measure(intent);
		assert.equal(
			current.replay.uncovered.length,
			0,
			"generation coverage gap: unaccounted replay",
		);
		for (const side of [current.predecessor, current.successor]) {
			if (side && side.status !== "complete")
				throw new Error(`generation coverage ${side.status}: ${report}`);
		}
		assert.deepEqual(current, this.effects.read(report));
	}
	async admit(intent: GenerationIntent) {
		const generation = this.generation(intent.to);
		for (const node of endpoints)
			for (const role of ["runtime", "admin"] as const) {
				await this.servers.enable(
					node,
					generation,
					role,
					this.position(generation),
				);
				this.interruptAdmission?.();
			}
	}
	async verifyAdmission(intent: GenerationIntent) {
		for (const node of endpoints)
			for (const cred of Object.values(
				this.servers.identities[this.generation(intent.to)],
			))
				assert.equal(
					await this.servers.run(node, (c) => c.ping(), cred),
					"PONG",
				);
	}
}
