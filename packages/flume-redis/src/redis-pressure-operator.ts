import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal, TopologyEffect } from "@joaofnds/flume/operator";
import { ReclaimOptions, resolveReclaim } from "./options";
import {
	RedisPressure,
	RedisPressureObservation,
	RedisPressureProfile,
} from "./redis-pressure";
import { RedisPressureSession } from "./redis-pressure-connection";
import { maxRedisPressureFleet } from "./redis-pressure-retirement";
import {
	drift,
	fields,
	RedisRegistration,
	RedisTopologyReceipt,
	sameReceipt,
} from "./redis-registration";

export type {
	RedisPressureObservation,
	RedisPressureProfile,
	RedisPressureWriter,
} from "./redis-pressure";

/** A trusted physical endpoint. A recorded pressure action binds this inventory to the generation. */
export interface RedisPressureEndpoint {
	readonly client: RedisPressureSession;
	readonly runId: string;
	readonly role: "primary" | "replica";
	readonly profile: RedisPressureProfile;
}

interface Member {
	readonly runId: string;
	readonly role: "primary" | "replica";
	readonly client: RedisPressureSession;
	readonly pressure: RedisPressure;
	readonly maxMemoryBytes: number;
}
export interface RedisFleetObservation {
	readonly runId: string;
	readonly role: RedisPressureEndpoint["role"];
	readonly memory: RedisPressureObservation;
}

const kind = "redis.pressure";
function field(info: string, name: string): string | undefined {
	return info
		.split("\r\n")
		.find((line) => line.startsWith(`${name}:`))
		?.slice(name.length + 1);
}
function hot(node: RedisFleetObservation) {
	return node.memory.usedBytes >= node.memory.thresholdBytes;
}

export class RedisPressureOperator {
	private readonly members: readonly Member[];
	private readonly contract: string;
	private readonly receipt: RedisTopologyReceipt;
	constructor(
		private readonly journal: DeploymentJournal,
		private readonly manifest: TopologyManifest,
		receipt: RedisTopologyReceipt,
		endpoints: readonly RedisPressureEndpoint[],
		reclaim?: Partial<ReclaimOptions>,
	) {
		if (
			!Array.isArray(endpoints) ||
			!endpoints.length ||
			endpoints.length > maxRedisPressureFleet ||
			endpoints.filter((node) => node.role === "primary").length !== 1 ||
			new Set(endpoints.map((node) => node.runId)).size !== endpoints.length
		)
			throw drift("distinct pressure endpoints and one primary");
		const settings = resolveReclaim(reclaim);
		this.receipt = RedisRegistration.bind(manifest, receipt, settings).receipt;
		this.members = endpoints
			.map(({ client, profile, runId, role }) => {
				if (
					!/^[a-f0-9]{40}$/.test(runId) ||
					client?.runId !== runId ||
					(role !== "primary" && role !== "replica")
				)
					throw drift("pressure endpoint identity");
				return {
					client,
					pressure: new RedisPressure(
						client,
						manifest,
						this.receipt,
						profile,
						settings,
					),
					runId,
					role,
					maxMemoryBytes: profile.maxMemoryBytes,
				};
			})
			.sort((a, b) => a.runId.localeCompare(b.runId));
		if (
			new Set(this.members.map((member) => member.pressure.writerContract))
				.size !== 1
		)
			throw drift("replicated runtime ACL contract");
		this.contract = JSON.stringify([
			this.receipt.authority,
			this.receipt.revision,
			this.members[0].pressure.writerContract,
			this.members.map((node) => [node.runId, node.role, node.maxMemoryBytes]),
		]);
	}
	private authority() {
		const pressure = this.journal.receipt(kind, this.manifest.generation);
		if (pressure && JSON.parse(pressure).state === "retired")
			throw drift("retired pressure generation");
		const native = this.journal.receipt(
			"redis.routes",
			this.manifest.generation,
		);
		if (
			!native ||
			this.journal.status().authority !== this.receipt.authority ||
			!sameReceipt(this.receipt, JSON.parse(native))
		)
			throw drift("journal-bound pressure registration");
	}
	private async inventory() {
		this.authority();
		const observations = await Promise.all(
			this.members.map(async (member) => {
				const info = String(
					await member.client.sendCommand(["INFO", "server", "replication"]),
				);
				const master = member.role === "primary";
				if (
					field(info, "run_id") !== member.runId ||
					field(info, "role") !== (master ? "master" : "slave") ||
					field(info, "connected_slaves") !==
						String(master ? this.members.length - 1 : 0)
				)
					throw drift("physical pressure endpoint role or replica count");
				if (
					!master &&
					(field(info, "master_link_status") !== "up" ||
						field(info, "master_sync_in_progress") !== "0")
				)
					throw drift("replica is outside its primary history");
				const listed: string[] = [];
				let peer: string | undefined;
				if (master) {
					for (let i = 0; i < this.members.length - 1; i++) {
						const row = field(info, `slave${i}`);
						const address =
							row && /^ip=([^,]+),port=(\d+),state=online,/.exec(row);
						if (!address) throw drift("offline pressure replica");
						listed.push(JSON.stringify([address[1], address[2]]));
					}
				} else {
					const config = fields(
						await member.client.sendCommand([
							"CONFIG",
							"GET",
							"replica-announce-ip",
							"replica-announce-port",
						]),
					);
					const address =
						String(config.get("replica-announce-ip") ?? "") ||
						/(?:^| )laddr=(.+?):\d+(?: |$)/.exec(
							String(await member.client.sendCommand(["CLIENT", "INFO"])),
						)?.[1];
					const port =
						String(config.get("replica-announce-port")) === "0"
							? field(info, "tcp_port")
							: String(config.get("replica-announce-port"));
					if (!address || !port) throw drift("unobserved replica peer address");
					peer = JSON.stringify([address.replace(/^\[|\]$/g, ""), port]);
				}
				const replId = field(info, "master_replid");
				if (!replId || !/^[a-f0-9]{40}$/.test(replId))
					throw drift("native replication lineage");
				return { listed, peer, replId };
			}),
		);
		const advertised = observations.flatMap((node) => node.listed).sort();
		const observed = observations
			.flatMap((node) => (node.peer ? [node.peer] : []))
			.sort();
		if (
			new Set(observed).size !== observed.length ||
			JSON.stringify(advertised) !== JSON.stringify(observed)
		)
			throw drift("primary and replica peer inventory");
		if (new Set(observations.map((node) => node.replId)).size !== 1)
			throw drift("inconsistent primary replication lineage");
	}
	async inspect(): Promise<readonly RedisFleetObservation[]> {
		await this.inventory();
		return Promise.all(
			this.members.map(async ({ runId, role, pressure }) => ({
				runId,
				role,
				memory: await pressure.inspect(),
			})),
		);
	}
	private lastState(): "paused" | "open" | undefined {
		const saved = this.journal.receipt(kind, this.manifest.generation);
		if (saved === undefined) return;
		const result = JSON.parse(saved);
		if (
			result.contract !== this.contract ||
			!["paused", "open"].includes(result.state)
		)
			throw drift("registered pressure inventory changed");
		return result.state;
	}
	private reclaimed() {
		const pause = this.journal.receiptRevision(kind, this.manifest.generation);
		if (this.lastState() !== "paused" || pause === undefined)
			throw drift("a prior pressure pause");
		for (const { topic } of this.manifest.topics) {
			const target = JSON.stringify([this.manifest.generation, topic.key()]);
			const receipt = this.journal.receipt("redis.trim", target);
			if (!receipt) continue;
			const { reclaimedAt } = JSON.parse(receipt);
			if (Number.isSafeInteger(reclaimedAt) && reclaimedAt > pause) return;
		}
		throw drift("confirmed same-generation reclamation after this pause");
	}
	private async apply(action: "pause" | "resume") {
		const outcomes = await Promise.allSettled(
			this.members.map((member) => member.pressure.apply(action)),
		);
		const errors = outcomes.flatMap((outcome) =>
			outcome.status === "rejected" ? [outcome.reason] : [],
		);
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1)
			throw new AggregateError(errors, "Redis fleet ACL updates failed");
		const observed = await this.inspect();
		const state = action === "pause" ? "paused" : "open";
		if (observed.some((node) => node.memory.state !== state))
			throw drift("fleet pressure convergence");
		return observed;
	}
	private async execute(action: "pause" | "resume", expectedRevision: number) {
		let failure: { cause: unknown } | undefined;
		const submit: TopologyEffect["apply"] = async (
			_intent,
			_id,
			checkpoint,
		) => {
			if (
				checkpoint.saved !== undefined &&
				checkpoint.saved !== "rollback-resume"
			)
				throw drift("pressure request is under physical retirement");
			const before = await this.inspect();
			if (action === "resume" && checkpoint.saved === undefined) {
				this.reclaimed();
				try {
					if (before.some(hot)) throw drift("insufficient fleet headroom");
					if ((await this.apply("resume")).some(hot))
						throw drift("insufficient headroom after resume");
					return JSON.stringify({ state: "open", contract: this.contract });
				} catch (cause) {
					failure = { cause };
					// A retried or restarted operator must finish closing the fleet.
				}
			}
			try {
				if (failure) {
					checkpoint.save("rollback-resume");
					await this.inventory();
				}
				await this.apply("pause");
			} catch (cause) {
				if (failure)
					throw new AggregateError(
						[failure.cause, cause],
						"Redis pressure resume and rollback failed",
						{ cause: failure.cause },
					);
				throw cause;
			}
			return JSON.stringify({
				state: "paused",
				contract: this.contract,
				resumeFailed: action === "resume",
			});
		};
		const saved = await this.journal.execute(
			{
				kind,
				target: this.manifest.generation,
				contract: JSON.stringify([this.contract, action]),
				expectedRevision,
			},
			{
				capture: async () => {
					const observations = await this.inspect();
					if (action === "resume") {
						this.reclaimed();
						if (observations.some(hot))
							throw drift("insufficient fleet headroom");
					}
					return JSON.stringify({
						action,
						inventory: this.members.map((node) => node.runId),
					});
				},
				apply: submit,
				reconcile: submit,
			},
		);
		// A confirmed rollback is durable even though the requested resume failed.
		if (failure) throw failure.cause;
		if (JSON.parse(saved).resumeFailed)
			throw drift("previous pressure resume failed and the fleet was paused");
	}
	/** Poll from an administrative process. Every endpoint is checked even with no live workers. */
	async sample(
		expectedRevision: number,
	): Promise<readonly RedisFleetObservation[]> {
		const status = this.journal.status();
		if (status.revision !== expectedRevision)
			throw drift("pressure journal revision");
		if (status.pending) {
			if (
				status.pending.kind !== kind ||
				status.pending.target !== this.manifest.generation
			)
				throw drift("another journal operation is pending");
			const pending = JSON.parse(status.pending.intent);
			if (pending.action !== "pause" && pending.action !== "resume")
				throw drift("invalid pending pressure action");
			await this.execute(pending.action, expectedRevision);
			return this.inspect();
		}
		const observed = await this.inspect();
		const closed = observed.every((node) => node.memory.state === "paused");
		const wasPaused = this.lastState() === "paused";
		if (wasPaused && closed) return observed;
		if (
			wasPaused ||
			observed.some((node) => hot(node) || node.memory.state !== "open")
		) {
			await this.execute("pause", expectedRevision);
			return this.inspect();
		}
		return observed;
	}
	async resume(
		expectedRevision: number,
	): Promise<readonly RedisFleetObservation[]> {
		await this.execute("resume", expectedRevision);
		return this.inspect();
	}
}
