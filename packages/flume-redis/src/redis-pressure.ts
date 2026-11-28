import { Topic, TopologyManifest, validateAddressPart } from "@joaofnds/flume";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisPressureSession } from "./redis-pressure-connection";
import {
	drift,
	RedisRegistration,
	RedisTopologyReceipt,
} from "./redis-registration";
import { runtimeAccess } from "./redis-runtime-acl";

export interface RedisPressureWriter {
	readonly principal: string;
	readonly live: readonly Topic[];
	readonly parking: readonly Topic[];
	readonly replay?: readonly Topic[];
}

export interface RedisPressureProfile {
	readonly maxMemoryBytes: number;
	readonly runtimeUsers: readonly (string | RedisPressureWriter)[];
	readonly adminUsers: readonly string[];
}

export interface RedisPressureObservation {
	readonly sampledAt: number;
	readonly maxMemoryBytes: number;
	readonly usedBytes: number;
	readonly rssBytes: number;
	readonly excludedBytes: number;
	readonly thresholdBytes: number;
	readonly state: "open" | "paused" | "mixed";
}

// Pressure pauses both live and replay XADD while preserving parking and broadcast claims.

function bytes(field: string, value: unknown): number {
	const n = Number(value);
	if (
		typeof value === "undefined" ||
		value === null ||
		!Number.isSafeInteger(n) ||
		n < 0 ||
		String(n) !== String(value)
	)
		throw drift(`memory field ${field}`);
	return n;
}

function principals(
	value: readonly string[],
	field: string,
): readonly string[] {
	if (!Array.isArray(value) || !value.length) throw drift(field);
	const unique = new Set<string>();
	for (const name of value) {
		validateAddressPart(name, field);
		if (unique.has(name)) throw drift(field);
		unique.add(name);
	}
	return Object.freeze([...unique].sort());
}

export class RedisPressure {
	readonly writerContract: string;
	private readonly registration: RedisRegistration;
	private readonly routes = new Map<
		string,
		{ live: string[]; parking: string[] }
	>();
	private readonly runtimeUsers: readonly string[];
	private readonly adminUsers: readonly string[];
	private readonly maximum: number;

	constructor(
		private readonly client: RedisPressureSession,
		manifest: TopologyManifest,
		receipt: RedisTopologyReceipt,
		profile: RedisPressureProfile,
		reclaim?: Partial<ReclaimOptions>,
	) {
		this.registration = RedisRegistration.bind(
			manifest,
			receipt,
			resolveReclaim(reclaim),
		);
		this.maximum = profile.maxMemoryBytes;
		if (!Number.isSafeInteger(this.maximum) || this.maximum < 1)
			throw drift("finite positive capacity-domain memory");
		this.runtimeUsers = principals(
			profile.runtimeUsers.map((user) =>
				typeof user === "string" ? user : user.principal,
			),
			"redis.pressure.runtimeUsers",
		);
		this.adminUsers = principals(
			profile.adminUsers,
			"redis.pressure.adminUsers",
		);
		if (this.runtimeUsers.some((name) => this.adminUsers.includes(name)))
			throw drift("disjoint runtime and administrative principals");
		const live = manifest.topics.map((part) => part.topic);
		const parking = manifest.topics.flatMap((part) =>
			part.subscriptions.map((member) => member.parking),
		);
		for (const user of profile.runtimeUsers) {
			const policy =
				typeof user === "string" ? { principal: user, live, parking } : user;
			const keys = (
				list: readonly Topic[],
				allowed: readonly Topic[],
				replay = false,
			) => {
				if (
					!Array.isArray(list) ||
					list.length > allowed.length ||
					!list.every(
						(item) =>
							item instanceof Topic &&
							allowed.some((topic) => topic.key() === item.key()),
					)
				)
					throw drift("declared pressure writer routes");
				const streams = list
					.map((item) =>
						replay
							? this.registration.addresses.replay(item)
							: this.registration.addresses.stream(item),
					)
					.sort();
				if (new Set(streams).size !== streams.length)
					throw drift("duplicate pressure writer route");
				return streams;
			};
			this.routes.set(policy.principal, {
				live: [
					...keys(policy.live, live),
					...keys(
						typeof user === "string" ? [] : (user.replay ?? []),
						parking,
						true,
					),
				],
				parking: keys(policy.parking, parking),
			});
		}
		if (![...this.routes.values()].some((routes) => routes.live.length))
			throw drift("at least one live writer");
		this.writerContract = JSON.stringify([
			this.adminUsers,
			this.runtimeUsers.map((user) => [user, this.routes.get(user)]),
		]);
	}

	async inspect(): Promise<RedisPressureObservation> {
		await this.registration.verifySeal(this.client);
		const memory = String(await this.client.sendCommand(["INFO", "memory"]));
		const info = new Map(
			memory
				.split(/\r?\n/)
				.map((line) => line.split(":", 2) as [string, string]),
		);
		const usedBytes = bytes("used_memory", info.get("used_memory"));
		const maxMemoryBytes = bytes("maxmemory", info.get("maxmemory"));
		if (
			maxMemoryBytes !== this.maximum ||
			info.get("maxmemory_policy") !== "noeviction"
		)
			throw drift("capacity-domain maxmemory/noeviction policy");
		const listed = await this.client.sendCommand(["ACL", "USERS"]);
		const expected = [...this.runtimeUsers, ...this.adminUsers].sort();
		if (
			!Array.isArray(listed) ||
			JSON.stringify(listed.map(String).sort()) !== JSON.stringify(expected)
		)
			throw drift("unmanaged capacity-domain principal");
		const current = String(await this.client.sendCommand(["ACL", "WHOAMI"]));
		if (!this.adminUsers.includes(current))
			throw drift("pressure administrator");
		const states = new Set<string>();
		for (const user of this.runtimeUsers) {
			const state = (await this.access(user)).state;
			if (state) states.add(state);
		}
		return Object.freeze({
			sampledAt: Date.now(),
			maxMemoryBytes,
			usedBytes,
			rssBytes: bytes("used_memory_rss", info.get("used_memory_rss")),
			excludedBytes: bytes(
				"mem_not_counted_for_evict",
				info.get("mem_not_counted_for_evict"),
			),
			thresholdBytes: Math.floor(this.maximum * 0.75),
			state:
				states.size > 1 ? "mixed" : states.has("paused") ? "paused" : "open",
		});
	}

	private async access(
		user: string,
	): Promise<{ state: "open" | "paused" | null; preserved: string[] }> {
		const { addresses } = this.registration;
		const issuance = await this.client.sendCommand([
			"GET",
			addresses.principalKey(user),
		]);
		const routes = this.routes.get(user);
		if (!routes) throw drift("registered pressure writer");
		const { writes, preserved } = await runtimeAccess(
			this.client,
			user,
			this.registration,
			issuance === null ? null : addresses.claimKey(String(issuance)),
			routes.parking,
		);
		if (
			routes.parking.some((key) => !writes.has(key)) ||
			[...writes].some(
				(key) => !routes.live.includes(key) && !routes.parking.includes(key),
			)
		)
			throw drift("registered writer permissions");
		const count = routes.live.filter((key) => writes.has(key)).length;
		if (count !== 0 && count !== routes.live.length)
			throw drift("partial live writer permission");
		return {
			state: routes.live.length === 0 ? null : count === 0 ? "paused" : "open",
			preserved,
		};
	}

	async apply(action: "pause" | "resume"): Promise<RedisPressureObservation> {
		if (action !== "pause" && action !== "resume")
			throw drift("pressure action");
		const before = await this.inspect();
		if (action === "resume" && before.usedBytes >= before.thresholdBytes)
			throw drift("insufficient headroom to resume live writes");
		for (const [user, routes] of this.routes) {
			const { preserved } = await this.access(user);
			const selectors = [
				routes.parking,
				...(action === "resume" ? [routes.live] : []),
			]
				.filter((keys) => keys.length)
				.map((keys) => `(+xadd ${keys.map((key) => `~${key}`).join(" ")})`);
			const reply = await this.client.sendCommand([
				"ACL",
				"SETUSER",
				user,
				"clearselectors",
				...selectors,
				...preserved,
			]);
			if (String(reply) !== "OK")
				throw drift("unconfirmed pressure ACL update");
		}
		if (String(await this.client.sendCommand(["ACL", "SAVE"])) !== "OK")
			throw drift("unconfirmed pressure ACL persistence");
		const after = await this.inspect();
		if (after.state !== (action === "pause" ? "paused" : "open"))
			throw drift("pressure ACL verification");
		return after;
	}
}
