import { ManifestSubscription, Topic, TopologyManifest } from "@joaofnds/flume";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisAdminClient, RedisAdminSession } from "./redis-admin-session";
import {
	drift,
	fields,
	RedisRegistration,
	RedisTopologyReceipt,
	sameReceipt,
	streamId,
} from "./redis-registration";

export type { RedisAdminClient } from "./redis-admin-session";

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
		const routes = manifest.topics.flatMap(({ topic, subscriptions }) => [
			topic,
			...subscriptions.map((member) => member.parking),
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
					...routes.flatMap((topic) => {
						const stream = addresses.stream(topic);
						return [stream, addresses.routeKey(stream)];
					}),
					...manifest.topics.flatMap((part) =>
						part.subscriptions.map((member) =>
							addresses.specificationKey(this.registration.group(member)),
						),
					),
				];
				if (Number(await this.client.sendCommand(["EXISTS", ...keys])) !== 0)
					throw drift("unsealed generation with surviving resources");
				await this.transaction(
					[
						[
							"MSET",
							addresses.seal,
							revision,
							addresses.membershipRevision,
							"0",
						],
					],
					["OK"],
				);
			},
		);
		for (const topic of routes) await this.provisionRoute(topic);
		return this.registration.receipt;
	}

	async verifyRoutes(receipt: RedisTopologyReceipt): Promise<void> {
		if (!sameReceipt(this.registration.receipt, receipt))
			throw drift("trusted route receipt");
		await this.registration.verifyRoutes(this.client);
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

	private async provisionRoute(topic: Topic): Promise<void> {
		const { addresses, revision } = this.registration;
		const stream = addresses.stream(topic);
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
				return this.registration.verifyRoute(this.client, topic);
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
				return this.registration.verifyRoute(this.client, topic);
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
		const receipt = await this.get(addresses.specificationKey(group));
		if (receipt !== null) {
			if (receipt.startsWith(`pending/${revision}/`))
				return streamId(receipt.slice(`pending/${revision}/`.length));
			return this.registration.verifyMember(this.client, member);
		}
		const stream = addresses.stream(member.topic);
		if ((await this.groups(stream)).has(group))
			throw drift("group without enrollment intent");
		const info = fields(
			await this.client.sendCommand(["XINFO", "STREAM", stream]),
		);
		const first = info.get("first-entry");
		if (member.startFrom === "new" || first === null)
			return streamId(String(info.get("last-generated-id")));
		if (!Array.isArray(first)) throw drift("first retained entry");
		const [ms, seq] = streamId(String(first[0])).split("-").map(BigInt);
		return seq > 0n ? `${ms}-${seq - 1n}` : `${ms - 1n}-18446744073709551615`;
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
			const receipt = await this.get(key);
			if (receipt === ready || receipt === pending) return;
			if (receipt !== null || (await this.groups(stream)).has(group))
				throw drift("group enrollment intent");
			await this.transaction([["SET", key, pending]], ["OK"]);
		});
		await this.session.watched(keys, async () => {
			const receipt = await this.get(key);
			if (receipt === ready) return;
			if (receipt !== pending) throw drift("group enrollment intent");
			const observed = (await this.groups(stream)).get(group);
			if (observed !== undefined) {
				if (observed !== frontier)
					throw drift("unconfirmed native group frontier");
				return;
			}
			const epoch = await this.registration.membershipRevision(this.client);
			await this.transaction(
				[
					["XGROUP", "CREATE", stream, group, frontier],
					["SET", addresses.membershipRevision, String(epoch + 1)],
				],
				["OK", "OK"],
			);
		});
		await this.session.watched(keys, async () => {
			const receipt = await this.get(key);
			if (receipt === ready) return;
			if (
				receipt !== pending ||
				(await this.groups(stream)).get(group) !== frontier
			)
				throw drift("unconfirmed native group frontier");
			await this.confirm(key, ready);
		});
		await this.registration.verifyMember(this.client, member);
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
