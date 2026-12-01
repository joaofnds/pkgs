import {
	InvalidFlumeConfigurationError,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisAdminClient, RedisAdminSession } from "./redis-admin-session";
import { redisNow } from "./redis-parking-native";
import {
	drift,
	fields,
	missing,
	RedisRegistration,
	RedisTopologyReceipt,
	streamCounter,
	streamId,
} from "./redis-registration";
import { compareStreamIds } from "./stream-id";

const MAX_SPAN = 64;
const MAX_ID_PART = 18446744073709551615n;
const MAX_PARKING_RETENTION_MS = 365 * 86_400_000;

export interface RedisTrimIntent extends RedisTopologyReceipt {
	readonly topic: string;
	readonly replayMember?: string;
	readonly membershipRevision: number;
	readonly memberships: readonly string[];
	readonly maxEntries: number;
	readonly cutoff: string | null;
	readonly evidenceCutoff: string | null;
	readonly selected: number;
	readonly state: "settled" | "pinned" | "empty";
	readonly depth: number;
	readonly pending: number;
	readonly lag: number | null;
}

export interface RedisExpiryIntent extends RedisTopologyReceipt {
	readonly retentionMs: number;
	readonly maxEntries: number;
	readonly cutoff: string | null;
}

function nextId(id: string): string {
	const [ms, seq] = streamId(id).split("-").map(BigInt);
	if (seq < MAX_ID_PART) return `${ms}-${seq + 1n}`;
	if (ms < MAX_ID_PART) return `${ms + 1n}-0`;
	return id;
}

export class RedisRetention {
	private readonly registration: RedisRegistration;
	private readonly session: RedisAdminSession;
	private readonly lease: number;
	constructor(
		private readonly client: RedisAdminClient,
		manifest: TopologyManifest,
		receipt: RedisTopologyReceipt,
		reclaim?: Partial<ReclaimOptions>,
	) {
		const settings = resolveReclaim(reclaim);
		this.registration = RedisRegistration.bind(manifest, receipt, settings);
		this.session = new RedisAdminSession(client);
		this.lease = settings.minIdleTime;
	}
	get receipt(): RedisTopologyReceipt {
		return this.registration.receipt;
	}

	async membershipRevision(): Promise<number> {
		await this.registration.verifySeal(this.client);
		return this.registration.membershipRevision(this.client);
	}

	private async qualify(): Promise<void> {
		const reply = await this.client.sendCommand(["INFO", "server"]);
		const version = /^redis_version:(\d+)\.(\d+)\.(\d+)\r?$/m.exec(
			String(reply),
		);
		if (
			!version ||
			Number(version[1]) < 8 ||
			(Number(version[1]) === 8 && Number(version[2]) < 2)
		)
			throw drift("ACKED trim requires Redis 8.2.0 or later");
	}

	async inspectTrim(
		topic: Topic,
		expectedMembershipRevision: number,
		maxEntries: number,
		upperCutoff: string | null,
	): Promise<RedisTrimIntent> {
		return this.inspect(
			topic,
			expectedMembershipRevision,
			maxEntries,
			upperCutoff === null ? null : streamId(upperCutoff),
		);
	}

	private async inspect(
		topic: Topic,
		expectedMembershipRevision: number,
		maxEntries: number,
		upperCutoff: string | null,
	): Promise<RedisTrimIntent> {
		requireSpan(maxEntries);
		const { addresses, manifest } = this.registration;
		const partition = manifest.partition(topic);
		const members = topic.parking
			? partition.subscriptions.filter((member) => member.parking.equals(topic))
			: partition.subscriptions;
		if (!members.length)
			throw drift("live retention requires at least one declared entitlement");
		await this.qualify();
		if ((await this.membershipRevision()) !== expectedMembershipRevision)
			throw drift("stale membership revision");
		const stream = topic.parking
			? addresses.replay(topic)
			: addresses.stream(topic);
		await this.registration.verifyStream(this.client, stream);
		const rows = await this.client.sendCommand(["XINFO", "GROUPS", stream]);
		if (!Array.isArray(rows)) throw drift("group set");
		const groups = new Map(
			rows.map(fields).map((info) => [String(info.get("name")), info]),
		);
		let floor = upperCutoff ?? "0-0";
		let lag: number | null = 0;
		let pending = 0;
		const memberships: string[] = [];
		for (const member of members) {
			const group = this.registration.group(member);
			const info = groups.get(group);
			if (!info) throw missing("manifest-entitled group");
			await this.registration.verifyRoute(this.client, member.parking);
			const receipt = await this.client.sendCommand([
				"GET",
				addresses.specificationKey(group),
			]);
			const origin = topic.parking
				? "0-0"
				: this.registration.verifyGroupPosition(receipt, info);
			if (topic.parking)
				await this.registration.verifyMember(this.client, member);
			memberships.push(origin);
			const groupLag = info.get("lag");
			lag = groupLag == null || lag === null ? null : lag + Number(groupLag);
			pending += Number(info.get("pending"));
			const delivered = streamId(String(info.get("last-delivered-id")));
			let boundary = nextId(delivered);
			const oldest = await this.client.sendCommand([
				"XPENDING",
				stream,
				group,
				"-",
				"+",
				"1",
			]);
			if (!Array.isArray(oldest)) throw drift("pending summary");
			if (oldest.length) {
				if (!Array.isArray(oldest[0])) throw drift("pending entry");
				const id = streamId(String(oldest[0][0]));
				if (compareStreamIds(id, boundary) < 0) boundary = id;
			}
			if (compareStreamIds(boundary, floor) < 0) floor = boundary;
		}
		if (groups.size !== memberships.length)
			throw drift("unregistered native group");
		const depth = Number(await this.client.sendCommand(["XLEN", stream]));
		const selected =
			floor === "0-0"
				? []
				: await this.client.sendCommand([
						"XRANGE",
						stream,
						"-",
						`(${floor}`,
						"COUNT",
						String(maxEntries + 1),
					]);
		if (!Array.isArray(selected) || selected.length > maxEntries + 1)
			throw drift("selection span");
		const omitted = selected[maxEntries];
		const cutoff =
			selected.length === 0
				? null
				: omitted
					? streamId(String(omitted[0]))
					: floor;
		if ((await this.membershipRevision()) !== expectedMembershipRevision)
			throw drift("membership changed during selection");
		return Object.freeze({
			...this.registration.receipt,
			topic: topic.name,
			...(topic.parking && { replayMember: topic.key() }),
			membershipRevision: expectedMembershipRevision,
			evidenceCutoff: upperCutoff,
			memberships: Object.freeze(memberships),
			maxEntries,
			cutoff,
			selected: Math.min(maxEntries, selected.length),
			state: cutoff ? "settled" : depth ? "pinned" : "empty",
			depth,
			pending,
			lag,
		});
	}

	async trim(intent: RedisTrimIntent): Promise<number> {
		const { addresses, receipt } = this.registration;
		if (
			intent.authority !== receipt.authority ||
			intent.generation !== receipt.generation ||
			intent.revision !== receipt.revision
		)
			throw drift("stale trim authority or generation");
		const live = new Topic(intent.topic);
		const topic =
			intent.replayMember === undefined
				? live
				: this.registration.manifest
						.partition(live)
						.subscriptions.find(
							(member) => member.parking.key() === intent.replayMember,
						)?.parking;
		if (!topic) throw drift("unknown replay member trim intent");
		const stream = topic.parking
			? addresses.replay(topic)
			: addresses.stream(topic);
		if (
			!Number.isSafeInteger(intent.selected) ||
			intent.selected < 0 ||
			intent.selected > intent.maxEntries ||
			(intent.cutoff === null) !== (intent.selected === 0)
		)
			throw drift("recorded trim span");
		const limit = intent.cutoff === null ? null : streamId(intent.cutoff);
		if (
			limit !== null &&
			(intent.evidenceCutoff === null ||
				compareStreamIds(limit, streamId(intent.evidenceCutoff)) > 0)
		)
			throw drift("trim outside settlement evidence");
		return this.session.watched(
			[
				addresses.seal,
				addresses.membershipRevision,
				addresses.routeKey(stream),
			],
			async () => {
				const fresh = await this.inspect(
					topic,
					intent.membershipRevision,
					intent.maxEntries,
					limit,
				);
				if (
					JSON.stringify(fresh.memberships) !==
					JSON.stringify(intent.memberships)
				)
					throw drift("changed enrollment receipts");
				if (intent.cutoff === null) return 0;
				if (fresh.cutoff === null) {
					const remaining = await this.client.sendCommand([
						"XRANGE",
						stream,
						"-",
						`(${intent.cutoff}`,
						"COUNT",
						"1",
					]);
					if (!Array.isArray(remaining) || remaining.length !== 0)
						throw drift("previously selected entries are now pinned");
					return 0;
				}
				if (fresh.cutoff !== intent.cutoff || fresh.selected > intent.selected)
					throw drift("changed trim frontier");
				const [count] = await this.session.execute([
					["XTRIM", stream, "MINID", "=", intent.cutoff, "ACKED"],
				]);
				if (
					typeof count !== "number" ||
					!Number.isSafeInteger(count) ||
					count !== fresh.selected
				)
					throw drift("unexpected native trim count");
				return count;
			},
		);
	}

	async inspectExpiry(
		parking: Topic,
		retentionMs: number,
		maxEntries: number,
	): Promise<RedisExpiryIntent> {
		const { addresses, manifest, receipt } = this.registration;
		const members = manifest
			.partition(parking)
			.subscriptions.filter((member) => member.parking.equals(parking));
		if (!members.length)
			throw drift("parking expiry requires a declared member parking address");

		const floor =
			Math.max(...members.map((m) => m.parkingRetry.episodeTimeoutMs)) +
			this.lease;
		if (
			!Number.isSafeInteger(retentionMs) ||
			retentionMs <= floor ||
			retentionMs > MAX_PARKING_RETENTION_MS
		)
			throw new InvalidFlumeConfigurationError(
				"redis.expireParked.retentionMs",
				`an integer above ${floor} ms, the parking episode plus the lease, and at most ${MAX_PARKING_RETENTION_MS} ms`,
			);
		requireSpan(maxEntries);

		const sink = addresses.stream(parking);
		await this.registration.verifySeal(this.client);
		await this.registration.verifyStream(this.client, sink);

		const older = `${redisNow(await this.client.sendCommand(["TIME"])) - retentionMs}-0`;
		const selected = await this.client.sendCommand([
			"XRANGE",
			sink,
			"-",
			`(${older}`,
			"COUNT",
			String(maxEntries + 1),
		]);
		if (!Array.isArray(selected) || selected.length > maxEntries + 1)
			throw drift("selection span");

		const omitted = selected[maxEntries];
		return Object.freeze({
			...receipt,
			retentionMs,
			maxEntries,
			cutoff:
				selected.length === 0
					? null
					: omitted
						? streamId(String(omitted[0]))
						: older,
		});
	}

	async expire(parking: Topic, intent: RedisExpiryIntent): Promise<number> {
		const { addresses, receipt } = this.registration;
		if (
			intent.authority !== receipt.authority ||
			intent.generation !== receipt.generation ||
			intent.revision !== receipt.revision
		)
			throw drift("stale expiry authority or generation");
		if (intent.cutoff === null) return 0;

		const cutoff = streamId(intent.cutoff);
		const sink = addresses.stream(parking);
		return this.session.watched(
			[addresses.seal, addresses.routeKey(sink)],
			async () => {
				await this.registration.verifySeal(this.client);
				await this.registration.verifyStream(this.client, sink);

				const [count] = await this.session.execute([
					["XTRIM", sink, "MINID", "=", cutoff],
				]);
				return streamCounter(count);
			},
		);
	}
}

function requireSpan(maxEntries: number) {
	if (
		!Number.isSafeInteger(maxEntries) ||
		maxEntries < 1 ||
		maxEntries > MAX_SPAN
	)
		throw drift(`trim selection must contain 1 through ${MAX_SPAN} entries`);
}
