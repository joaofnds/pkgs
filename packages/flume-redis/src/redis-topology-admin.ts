import { ManifestSubscription, TopologyManifest } from "@joaofnds/flume";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisAdminClient, RedisAdminSession } from "./redis-admin-session";
import {
	parkingAttemptKey,
	parkingFenceKey,
	parkingProofKey,
	parkingRecordKeys,
	parkingRecoveryKey,
	parkingStripeAt,
} from "./redis-parking-keys";
import {
	drift,
	fields,
	missing,
	RedisRegistration,
	RedisTopologyReceipt,
	sameReceipt,
	streamId,
} from "./redis-registration";
import { compareStreamIds } from "./stream-id";

export type { RedisAdminClient } from "./redis-admin-session";

const SEED_SCAN_LIMIT = 256;

function count(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw drift("stream counter");
	return value;
}

function predecessor(id: string): string {
	const [ms, seq] = id.split("-").map(BigInt);
	return seq > 0n ? `${ms}-${seq - 1n}` : `${ms - 1n}-18446744073709551615`;
}

// WATCH belongs to a connection. The caller dedicates this RESP2 admin connection to
// the operator. node-redis checks its physical socket epoch again when executing MULTI.
export class RedisTopologyAdmin {
	private readonly registration: RedisRegistration;
	private readonly session: RedisAdminSession;
	constructor(
		private readonly client: RedisAdminClient,
		manifest: TopologyManifest,
		authority: string,
		reclaim?: Partial<ReclaimOptions>,
	) {
		this.session = new RedisAdminSession(client);
		this.registration = new RedisRegistration(
			manifest,
			authority,
			resolveReclaim(reclaim),
		);
	}

	get contractRevision(): string {
		return this.registration.revision;
	}

	async provisionRoutes(): Promise<RedisTopologyReceipt> {
		const { manifest, addresses, revision } = this.registration;
		const members = manifest.topics.flatMap((p) => p.subscriptions);
		const parking = members.map((member) => {
			const state = addresses.parkingState(member.parking);
			const slots = parkingRecordKeys(state, member.parkingRetry.maxPending);
			return {
				member,
				state,
				slots,
				stripes: slots.map((_, index) => parkingStripeAt(state, index)),
			};
		});
		const routes = manifest.topics.flatMap(({ topic, subscriptions }) => [
			addresses.stream(topic),
			...subscriptions.flatMap((member) => [
				addresses.stream(member.parking),
				addresses.replay(member.parking),
			]),
		]);
		await this.session.watched(
			[addresses.seal, addresses.membershipRevision],
			async () => {
				const sealed = await this.get(addresses.seal);
				if (sealed !== null) {
					await this.registration.verifySeal(this.client);
					await this.registration.membershipRevision(this.client);
					return;
				}
				const keys = [
					addresses.membershipRevision,
					...parking.flatMap(({ state, slots, stripes }) => [
						state,
						...slots,
						...stripes,
						parkingAttemptKey(state),
						parkingRecoveryKey(state),
						...slots.flatMap((_, index) => [
							parkingFenceKey(state, index),
							parkingProofKey(state, index),
						]),
					]),
					...routes.flatMap((stream) => [stream, addresses.routeKey(stream)]),
					...manifest.topics.flatMap((part) =>
						part.subscriptions.map((member) =>
							addresses.specificationKey(this.registration.group(member)),
						),
					),
				];
				await this.client.watch(keys);
				if (Number(await this.client.sendCommand(["EXISTS", ...keys])) !== 0)
					throw drift("unsealed generation with surviving resources");
				const initial = parking.map(({ member, state }) => {
					const p = member.parkingRetry;
					return [
						"HSET",
						state,
						"revision",
						revision,
						"sink",
						addresses.stream(member.parking),
						"maxPending",
						String(p.maxPending),
						"initial",
						String(p.initialMs),
						"maximum",
						String(p.maximumMs),
						"attempts",
						String(p.maxAttempts),
						"timeout",
						String(p.attemptTimeoutMs),
						"episode",
						String(p.episodeTimeoutMs),
					];
				});
				const slots = parking.flatMap(({ slots }) => slots);
				await this.transaction(
					[
						...initial,
						...slots.map((slot) => ["HSET", slot, "revision", revision]),
						[
							"MSET",
							addresses.seal,
							revision,
							addresses.membershipRevision,
							"0",
							...parking.flatMap(({ stripes }) =>
								stripes.flatMap((key) => [key, revision]),
							),
						],
					],
					[...initial.map(() => 8), ...slots.map(() => 1), "OK"],
				);
			},
		);
		for (const member of members) await this.verifyParking(member);
		for (const stream of routes) await this.provisionRoute(stream);
		return this.registration.receipt;
	}

	async verifyRoutes(receipt: RedisTopologyReceipt): Promise<void> {
		if (!sameReceipt(this.registration.receipt, receipt))
			throw drift("trusted route receipt");
		await this.registration.verifyRoutes(this.client);
		for (const partition of this.registration.manifest.topics)
			for (const member of partition.subscriptions)
				await this.verifyParking(member);
	}
	private async verifyParking(member: ManifestSubscription) {
		const { addresses, revision } = this.registration;
		const state = addresses.parkingState(member.parking);
		const slots = parkingRecordKeys(state, member.parkingRetry.maxPending);
		const [header, owners, stripes] = await Promise.all([
			this.client.sendCommand([
				"HMGET",
				state,
				"revision",
				"maxPending",
				"sink",
			]),
			Promise.all(
				slots.map((key) => this.client.sendCommand(["HGET", key, "revision"])),
			),
			this.client.sendCommand([
				"MGET",
				...slots.map((_, i) => parkingStripeAt(state, i)),
			]),
		]);
		if (
			!Array.isArray(header) ||
			header.length !== 3 ||
			!Array.isArray(stripes) ||
			stripes.length !== slots.length
		)
			throw drift("parking reservation state");
		if (
			header.includes(null) ||
			owners.includes(null) ||
			stripes.includes(null)
		)
			throw missing("parking reservation state");
		if (
			String(header[0]) !== revision ||
			String(header[1]) !== String(slots.length) ||
			String(header[2]) !== addresses.stream(member.parking) ||
			owners.some((value) => String(value) !== revision) ||
			stripes.some(
				(value) =>
					String(value) !== revision &&
					!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(String(value)),
			)
		)
			throw drift("parking reservation state");
	}
	async verifyEnrollment(
		member: ManifestSubscription,
		frontier: string,
	): Promise<void> {
		if (
			(await this.registration.verifyMember(this.client, member)) !==
			streamId(frontier)
		)
			throw drift("recorded enrollment frontier");
	}

	private async provisionRoute(stream: string): Promise<void> {
		const { addresses, revision } = this.registration;
		const marker = addresses.routeKey(stream);
		const temporary = `flume-provision:${revision}`;
		const keys = [addresses.seal, addresses.membershipRevision, marker];
		await this.session.watched(keys, async () => {
			await this.registration.verifySeal(this.client);
			const receipt = await this.get(marker);
			if (receipt !== null) {
				if (receipt !== revision && receipt !== `pending/${revision}`)
					throw drift("route intent");
				return;
			}
			if (String(await this.client.sendCommand(["TYPE", stream])) !== "none")
				throw drift("stream without provisioning intent");
			await this.transaction([["SET", marker, `pending/${revision}`]], ["OK"]);
		});
		await this.session.watched(keys, async () => {
			const receipt = await this.get(marker);
			if (receipt === revision)
				return this.registration.verifyStream(this.client, stream);
			if (receipt !== `pending/${revision}`) throw drift("route intent");
			const epoch = await this.registration.membershipRevision(this.client);
			const type = String(await this.client.sendCommand(["TYPE", stream]));
			if (type === "none") {
				await this.transaction(
					[
						["XGROUP", "CREATE", stream, temporary, "0-0", "MKSTREAM"],
						["XGROUP", "DESTROY", stream, temporary],
						["SET", addresses.membershipRevision, String(epoch + 1)],
					],
					["OK", 1, "OK"],
				);
				return;
			}
			if (type !== "stream") throw drift("pending route type");
			const groups = await this.groups(stream);
			if (groups.size === 1 && groups.has(temporary)) {
				await this.transaction(
					[
						["XGROUP", "DESTROY", stream, temporary],
						["SET", addresses.membershipRevision, String(epoch + 1)],
					],
					[1, "OK"],
				);
			} else if (groups.size) throw drift("pending route groups");
		});
		await this.session.watched(keys, async () => {
			if ((await this.get(marker)) === revision)
				return this.registration.verifyStream(this.client, stream);
			if (
				(await this.get(marker)) !== `pending/${revision}` ||
				(await this.groups(stream)).size !== 0 ||
				Number(await this.client.sendCommand(["XLEN", stream])) !== 0
			)
				throw drift("partially provisioned route");
			await this.confirm(marker, revision);
		});
	}

	async captureFrontier(member: ManifestSubscription): Promise<string> {
		const { addresses, revision } = this.registration;
		const group = this.registration.group(member);
		await this.registration.verifySeal(this.client);
		await this.registration.verifyRoute(this.client, member.topic);
		await this.registration.verifyRoute(this.client, member.parking);
		await this.registration.verifyStream(
			this.client,
			addresses.replay(member.parking),
		);
		const receipt = await this.get(addresses.specificationKey(group));
		if (receipt !== null) {
			if (receipt.startsWith(`pending/${revision}/`))
				return streamId(receipt.slice(`pending/${revision}/`.length));
			return this.registration.verifyMember(this.client, member);
		}
		const stream = addresses.stream(member.topic);
		if (
			(await this.groups(stream)).has(group) ||
			(await this.groups(addresses.replay(member.parking))).size
		)
			throw drift("group without enrollment intent");
		const info = fields(
			await this.client.sendCommand(["XINFO", "STREAM", stream]),
		);
		const first = info.get("first-entry");
		if (member.startFrom === "new" || first === null)
			return streamId(String(info.get("last-generated-id")));
		if (!Array.isArray(first)) throw drift("first retained entry");
		return predecessor(streamId(String(first[0])));
	}

	async enroll(member: ManifestSubscription, frontier: string): Promise<void> {
		const { addresses, revision } = this.registration;
		const group = this.registration.group(member);
		const stream = addresses.stream(member.topic);
		const key = addresses.specificationKey(group);
		const keys = [addresses.seal, addresses.membershipRevision, key];
		const ready = `${revision}/${streamId(frontier)}`;
		const pending = `pending/${ready}`;
		await this.session.watched(keys, async () => {
			await this.registration.verifySeal(this.client);
			await this.registration.verifyRoute(this.client, member.topic);
			await this.registration.verifyRoute(this.client, member.parking);
			await this.registration.verifyStream(
				this.client,
				addresses.replay(member.parking),
			);
			const receipt = await this.get(key);
			if (receipt === ready || receipt === pending) return;
			if (
				receipt !== null ||
				(await this.groups(stream)).has(group) ||
				(await this.groups(addresses.replay(member.parking))).size
			)
				throw drift("group enrollment intent");
			await this.transaction([["SET", key, pending]], ["OK"]);
		});
		const entriesRead = await this.entriesReadAt(stream, frontier);
		await this.session.watched(keys, async () => {
			const receipt = await this.get(key);
			if (receipt === ready) return;
			if (receipt !== pending) throw drift("group enrollment intent");
			const replay = addresses.replay(member.parking);
			const replayGroups = await this.groups(replay);
			if ([...replayGroups.keys()].some((name) => name !== group))
				throw drift("foreign replay group");
			const commands: string[][] = [];
			for (const [key, origin, observed, seed] of [
				[stream, frontier, (await this.groups(stream)).get(group), entriesRead],
				[replay, "0-0", replayGroups.get(group), undefined],
			] as const) {
				if (observed === undefined)
					commands.push([
						"XGROUP",
						"CREATE",
						key,
						group,
						origin,
						...(seed === undefined ? [] : ["ENTRIESREAD", String(seed)]),
					]);
				else if (observed !== origin)
					throw drift("unconfirmed native group frontier");
			}
			if (!commands.length) return;
			const epoch = await this.registration.membershipRevision(this.client);
			commands.push(["SET", addresses.membershipRevision, String(epoch + 1)]);
			await this.transaction(
				commands,
				commands.map(() => "OK"),
			);
		});
		await this.session.watched(keys, async () => {
			const receipt = await this.get(key);
			if (receipt === ready) return;
			if (
				receipt !== pending ||
				(await this.groups(stream)).get(group) !== frontier ||
				(await this.groups(addresses.replay(member.parking))).get(group) !==
					"0-0"
			)
				throw drift("unconfirmed native group frontier");
			await this.confirm(key, ready);
		});
		await this.registration.verifyMember(this.client, member);
	}

	private async entriesReadAt(
		stream: string,
		frontier: string,
	): Promise<number | undefined> {
		const [reply, above] = await this.session.snapshot([
			["XINFO", "STREAM", stream],
			[
				"XRANGE",
				stream,
				`(${frontier}`,
				"+",
				"COUNT",
				String(SEED_SCAN_LIMIT + 1),
			],
		]);
		const info = fields(reply);
		const added = count(info.get("entries-added"));
		if (
			compareStreamIds(
				streamId(String(info.get("last-generated-id"))),
				frontier,
			) <= 0
		)
			return added;

		const first = info.get("first-entry");
		if (!Array.isArray(above) || (first !== null && !Array.isArray(first)))
			throw drift("stream snapshot");
		if (
			first === null ||
			compareStreamIds(
				streamId(String(info.get("max-deleted-entry-id"))),
				frontier,
			) > 0
		)
			return undefined;

		const firstId = streamId(String(first[0]));
		if (predecessor(firstId) === frontier)
			return added - count(info.get("length"));
		if (
			compareStreamIds(firstId, frontier) <= 0 &&
			above.length <= SEED_SCAN_LIMIT
		)
			return added - above.length;
		return undefined;
	}

	// Confirmation invalidates earlier trim observations even if a preceding EXEC
	// installed the resource but its revision command failed.
	private async confirm(key: string, value: string): Promise<void> {
		const epoch = await this.registration.membershipRevision(this.client);
		await this.transaction(
			[
				[
					"MSET",
					key,
					value,
					this.registration.addresses.membershipRevision,
					String(epoch + 1),
				],
			],
			["OK"],
		);
	}

	private async groups(stream: string): Promise<Map<string, string>> {
		const reply = await this.client.sendCommand(["XINFO", "GROUPS", stream]);
		if (!Array.isArray(reply)) throw drift("group list");
		return new Map(
			reply
				.map(fields)
				.map((group) => [
					String(group.get("name")),
					streamId(String(group.get("last-delivered-id"))),
				]),
		);
	}

	private async get(key: string): Promise<string | null> {
		const value = await this.client.sendCommand(["GET", key]);
		return value === null ? null : String(value);
	}

	private async transaction(
		commands: string[][],
		expected: (string | number)[],
	): Promise<void> {
		const result = await this.session.execute(commands);
		if (
			result.some((value, index) => String(value) !== String(expected[index]))
		)
			throw drift("unexpected transaction reply");
	}
}
