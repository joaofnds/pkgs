import {
	MAX_PARKING_FRAME_BYTES,
	type ManifestSubscription,
	type TopologyManifest,
} from "@joaofnds/flume";
import type { RedisParkingIncident } from "./broker-probe";
import { type ReclaimOptions, resolveReclaim } from "./options";
import {
	type RedisAdminClient,
	RedisAdminSession,
} from "./redis-admin-session";
import { RedisParkingAdminConnection } from "./redis-parking-admin-connection";
import {
	parkingProofKey,
	parkingRecordKey,
	parkingRecordKeys,
	parkingStripeKey,
} from "./redis-parking-keys";
import {
	getIncident,
	getParkingRow,
	parkingSlots,
	retirementCommands,
} from "./redis-parking-native";
import {
	drift,
	RedisRegistration,
	type RedisTopologyReceipt,
	streamId,
} from "./redis-registration";

export interface RedisParkingDecision {
	readonly slot: number;
	readonly attempts: number;
	readonly totalAttempts: number;
	readonly episode: number;
	readonly next: number;
	readonly ends?: number;
	readonly untilMs?: number;
	readonly token?: string | null;
	readonly issue?:
		"unknown" | "permission" | "missing" | "capacity" | "refused" | "confirmed";
	readonly principal?: string;
	readonly position?: string;
}

/** Run with the independently authenticated operator on a dedicated RESP2 connection. */
export class RedisParkingOperator {
	private readonly registration: RedisRegistration;
	private readonly session: RedisAdminSession;
	private readonly client: RedisParkingAdminConnection;
	constructor(
		client: RedisAdminClient & { destroy(): void },
		manifest: TopologyManifest,
		receipt: RedisTopologyReceipt,
		reclaim?: Partial<ReclaimOptions>,
	) {
		this.registration = RedisRegistration.bind(
			manifest,
			receipt,
			resolveReclaim(reclaim),
		);
		this.client = RedisParkingAdminConnection.bind(client);
		this.session = new RedisAdminSession(this.client, client);
	}

	private target(
		member: ManifestSubscription,
		route: "live" | "replay",
		position: string,
	) {
		if (route !== "live" && route !== "replay")
			throw drift("parking source route");
		const group = this.registration.group(member),
			{ addresses } = this.registration;
		const id = streamId(position);
		return {
			state: addresses.parkingState(member.parking),
			operation: `${route}:${id}`,
			id,
			group,
			source:
				route === "live"
					? addresses.stream(member.topic)
					: addresses.replay(member.parking),
			sink: addresses.stream(member.parking),
		};
	}

	async inspect(
		member: ManifestSubscription,
		route: "live" | "replay",
		position: string,
	): Promise<RedisParkingDecision | undefined> {
		member = this.registered(member);
		const { state, operation } = this.target(member, route, position);
		if (
			String(await this.client.sendCommand(["HGET", state, "revision"])) !==
			this.registration.revision
		)
			throw drift("parking authority");
		const record = await this.record(
			state,
			operation,
			member.parkingRetry.maxPending,
		);
		return record && !record.invokable ? record.row : undefined;
	}

	private async record(state: string, operation: string, limit: number) {
		const slot = await this.slotOf(state, operation, limit);
		if (slot < 0) return;
		return this.row(state, operation, slot);
	}

	private async watchedRecord(state: string, operation: string, limit: number) {
		const slot = await this.slotOf(state, operation, limit);
		if (slot < 0) return;
		await this.client.watch([parkingRecordKey(state, slot)]);
		return this.row(state, operation, slot);
	}

	private async slotOf(state: string, operation: string, limit: number) {
		const directory = await parkingSlots(
			this.client,
			state,
			this.registration.revision,
			limit,
		);
		return directory.indexOf(operation);
	}

	private row(state: string, operation: string, slot: number) {
		return getParkingRow(
			this.client,
			state,
			operation,
			slot,
			this.registration.revision,
		);
	}

	async incident(
		member: ManifestSubscription,
	): Promise<RedisParkingIncident | undefined> {
		member = this.registered(member);
		await this.registration.verifySeal(this.client);
		const key = this.registration.addresses.parkingState(member.parking);
		return this.session.watched(
			[key, ...parkingRecordKeys(key, member.parkingRetry.maxPending)],
			async () => {
				const row = await getIncident(
					this.client,
					key,
					this.registration.revision,
					member.parkingRetry.maxPending,
				);
				if (!row) return;
				const old = await this.client.sendCommand(["HGET", key, "incident"]);
				if (String(old) !== JSON.stringify(row)) {
					try {
						await this.session.execute([
							[
								"HSET",
								key,
								"incident",
								JSON.stringify(row),
								...(row.status === "open" ? ["incident-open", row.id] : []),
							],
						]);
					} catch (e) {
						if (!String(e).includes("OOM")) throw e;
					}
				}
				return row;
			},
		);
	}

	private registered(member: ManifestSubscription) {
		this.registration.group(member);
		return this.registration.manifest.member(member.topic, member);
	}

	private async now() {
		const time = await this.client.sendCommand(["TIME"]);
		if (!Array.isArray(time)) throw drift("parking server time");
		return Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
	}

	async issueChallenge(
		member: ManifestSubscription,
		route: "live" | "replay",
		position: string,
		previousToken: string,
	): Promise<string> {
		member = this.registered(member);
		const { state, operation } = this.target(member, route, position);
		const limit = member.parkingRetry.maxPending;
		return this.session.watched(
			[state, parkingStripeKey(state, operation, limit)],
			async () => {
				const record = await this.watchedRecord(state, operation, limit);
				const row = record && !record.invokable ? record.row : undefined;
				const now = await this.now();
				if (
					!row ||
					!previousToken ||
					row.token !== previousToken ||
					row.issue !== "unknown" ||
					row.position ||
					row.untilMs === undefined ||
					now < row.untilMs ||
					((row.ends === undefined || now < row.ends) &&
						row.attempts < member.parkingRetry.maxAttempts &&
						!("trial" in row))
				)
					throw drift("a retired exhausted unknown parking reservation");
				await this.registration.verifyMember(this.client, member);
				const nonce = crypto.randomUUID();
				const proof = {
					token: previousToken,
					nonce,
					ticket: crypto.randomUUID(),
					issued: now,
					untilMs: now + 5000,
					proved: false,
				};
				await this.session.execute([
					[
						"HSET",
						parkingRecordKey(state, row.slot),
						"c",
						JSON.stringify(proof),
					],
					[
						"SET",
						parkingProofKey(state, row.slot),
						nonce,
						"PXAT",
						String(proof.untilMs),
					],
				]);
				return nonce;
			},
		);
	}

	async retryAfterRecovery(
		member: ManifestSubscription,
		route: "live" | "replay",
		position: string,
		previousToken: string,
	): Promise<void> {
		member = this.registered(member);
		const { state, operation, sink } = this.target(member, route, position);
		await this.session.watched(
			[
				state,
				parkingStripeKey(state, operation, member.parkingRetry.maxPending),
				this.registration.addresses.routeKey(sink),
			],
			async () => {
				const record = await this.watchedRecord(
					state,
					operation,
					member.parkingRetry.maxPending,
				);
				const row = record && !record.invokable ? record.row : undefined;
				if (
					!row ||
					typeof previousToken !== "string" ||
					!previousToken ||
					row.token !== previousToken ||
					!row.principal ||
					row.untilMs === undefined ||
					!row.issue ||
					row.position ||
					!["permission", "missing", "capacity", "unknown"].includes(row.issue)
				)
					throw drift(
						"a matching unresolved parking refusal with verifiable cause",
					);
				await this.registration.verifyMember(this.client, member);
				const now = await this.now();
				const expiryKey = parkingProofKey(state, row.slot);
				const slotKey = parkingRecordKey(state, row.slot);
				if (row.issue === "unknown") {
					await this.client.watch([expiryKey]);
					const nonce = await this.client.sendCommand(["GET", expiryKey]);
					const raw = await this.client.sendCommand(["HGET", slotKey, "c"]);
					const proof = raw && JSON.parse(String(raw));
					if (
						!proof ||
						proof.token !== previousToken ||
						proof.proved !== true ||
						nonce === null ||
						String(nonce) !== proof.nonce ||
						now < proof.issued ||
						now >= proof.untilMs
					)
						throw drift(
							"fresh round-trip proof from the affected worker publisher",
						);
				}
				if (
					now < row.untilMs ||
					(row.attempts < member.parkingRetry.maxAttempts &&
						(row.ends === undefined || now < row.ends) &&
						!("trial" in row))
				)
					throw drift("parking episode has not ended");
				for (const command of [
					["XINFO", "STREAM", sink],
					["XRANGE", sink, "0-0", "0-0"],
					["XADD", sink, "NOMKSTREAM", "*", "payload", "probe"],
				]) {
					const access = await this.client.sendCommand([
						"ACL",
						"DRYRUN",
						row.principal,
						...command,
					]);
					if (String(access) !== "OK")
						throw drift("parking writer still denied");
				}
				const info = String(await this.client.sendCommand(["INFO", "memory"]));
				const capacity = Number(/^maxmemory:(\d+)\r?$/m.exec(info)?.[1]),
					used = Number(/^used_memory:(\d+)\r?$/m.exec(info)?.[1]);
				if (
					!Number.isSafeInteger(capacity) ||
					!Number.isSafeInteger(used) ||
					(capacity > 0 &&
						capacity * 0.75 - used < 2 * MAX_PARKING_FRAME_BYTES) ||
					(row.issue === "capacity" && capacity === 0)
				)
					throw drift("insufficient verified parking headroom");
				const next = {
					...row,
					attempts: 0,
					episode: row.episode + 1,
					limit: 1,
					trial: true,
					token: null,
					last: now,
					next: now,
					ends: undefined,
					issue: "unknown",
				};
				const [updated] = await this.session.execute([
					["HSET", slotKey, "m", JSON.stringify(next)],
					["HDEL", slotKey, "c"],
					["DEL", expiryKey],
				]);
				if (updated !== 0) throw drift("existing parking decision changed");
			},
		);
	}

	async forgetSettled(
		member: ManifestSubscription,
		route: "live" | "replay",
		position: string,
	) {
		member = this.registered(member);
		const { state, source, id, group, operation } = this.target(
			member,
			route,
			position,
		);
		await this.registration.verifyMember(this.client, member);
		const limit = member.parkingRetry.maxPending;
		return this.session.watched(
			[
				state,
				source,
				parkingStripeKey(state, operation, limit),
				...parkingRecordKeys(state, limit),
			],
			async () => {
				const record = await this.record(state, operation, limit);
				if (!record || (!record.row.position && !record.invokable))
					return false;
				const pending = await this.client.sendCommand([
					"XPENDING",
					source,
					group,
					id,
					id,
					"1",
				]);
				if (!Array.isArray(pending) || pending.length) return false;
				await this.session.execute(
					await retirementCommands(
						this.client,
						state,
						this.registration.revision,
						member.parkingRetry.maxPending,
						operation,
						record.row,
					),
				);
				return true;
			},
		);
	}
}
