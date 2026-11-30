import { createHash } from "node:crypto";
import {
	ConsumerBindingError,
	ManifestSubscription,
	Topic,
	TopologyManifest,
	TopologyMismatchError,
	validateAddressPart,
} from "@joaofnds/flume";
import { ReclaimOptions } from "./options";
import { RedisAddresses } from "./redis-addresses";

import { compareStreamIds } from "./stream-id";
import { UnsupportedRetryDelayError } from "./unsupported-retry-delay-error";

export interface RedisTopologyClient {
	sendCommand(args: string[]): Promise<unknown>;
}

export function missing(resource: string): ConsumerBindingError {
	return new ConsumerBindingError(
		"missing-topology",
		new Error(`Missing Redis ${resource}`),
	);
}
export function drift(resource: string): ConsumerBindingError {
	return new ConsumerBindingError(
		"refused",
		new Error(`Incompatible Redis ${resource}`),
	);
}

export function fields(reply: unknown): Map<string, unknown> {
	if (!Array.isArray(reply) || reply.length % 2)
		throw drift("RESP2 topology response");
	const values = new Map<string, unknown>();
	for (let i = 0; i < reply.length; i += 2)
		values.set(String(reply[i]), reply[i + 1]);
	return values;
}

export function streamId(id: unknown): string {
	if (
		typeof id !== "string" ||
		!/^(0|[1-9][0-9]{0,19})-(0|[1-9][0-9]{0,19})$/.test(id) ||
		id.split("-").some((part) => BigInt(part) > 18446744073709551615n)
	)
		throw drift("stream frontier");
	return id;
}

export function streamCounter(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw drift("stream counter");
	return value;
}

export interface RedisTopologyReceipt {
	readonly authority: string;
	readonly generation: string;
	readonly revision: string;
}

export function sameReceipt(
	expected: RedisTopologyReceipt,
	actual: RedisTopologyReceipt,
): boolean {
	return (
		actual?.authority === expected.authority &&
		actual.generation === expected.generation &&
		actual.revision === expected.revision
	);
}

export class RedisRegistration {
	readonly receipt: RedisTopologyReceipt;
	readonly addresses: RedisAddresses;
	readonly revision: string;
	constructor(
		readonly manifest: TopologyManifest,
		authority: string,
		reclaim: ReclaimOptions,
	) {
		validateAddressPart(authority, "redis.registration.authority");
		for (const { subscriptions } of manifest.topics)
			for (const member of subscriptions) {
				if (
					member.hookRevision ||
					Object.values(member.retryDelay.source).includes("override")
				)
					throw new UnsupportedRetryDelayError();
				if (
					member.execution.source.leaseMs === "override" &&
					member.execution.leaseMs !== reclaim.minIdleTime
				)
					throw new TopologyMismatchError(
						"redis.subscription.execution.leaseMs",
						"the registered native reclaim.minIdleTime in milliseconds",
					);
			}
		this.addresses = new RedisAddresses(manifest.generation);
		this.revision = createHash("sha256")
			.update(
				JSON.stringify([
					authority,
					"native-parking-2",
					manifest.revision,
					reclaim.interval,
					reclaim.minIdleTime,
					reclaim.staggerMs ?? Math.min(250, reclaim.interval),
				]),
			)
			.digest("hex");
		this.receipt = Object.freeze({
			authority,
			generation: manifest.generation,
			revision: this.revision,
		});
	}
	/** Bind caller-owned data once. Native operations and host evidence use the resulting frozen identity. */
	static bind(
		manifest: TopologyManifest,
		input: RedisTopologyReceipt,
		reclaim: ReclaimOptions,
	): RedisRegistration {
		const { authority, generation, revision } = input;
		const expected = new RedisRegistration(manifest, authority, reclaim);
		if (!sameReceipt(expected.receipt, { authority, generation, revision }))
			throw drift("trusted topology receipt");
		return expected;
	}

	group(member: ManifestSubscription): string {
		const declared = this.manifest.member(member.topic, member);
		if (
			member.manifestRevision !== this.manifest.revision ||
			member.parking.key() !== declared.parking.key() ||
			member.startFrom !== declared.startFrom ||
			member.maxAttempts !== declared.maxAttempts ||
			member.hookRevision !== declared.hookRevision
		)
			throw drift("manifest subscription");
		return this.addresses.group(member, member.instanceId ?? "");
	}
	async verifySeal(client: RedisTopologyClient): Promise<void> {
		const value = await client.sendCommand(["GET", this.addresses.seal]);
		if (value === null) throw missing("generation seal");
		if (String(value) !== this.revision)
			throw drift("generation declaration or reclaim policy");
	}
	async verifyRoute(client: RedisTopologyClient, topic: Topic): Promise<void> {
		return this.verifyStream(client, this.addresses.stream(topic));
	}
	async verifyStream(
		client: RedisTopologyClient,
		stream: string,
	): Promise<void> {
		const [marker, type] = await Promise.all([
			client.sendCommand(["GET", this.addresses.routeKey(stream)]),
			client.sendCommand(["TYPE", stream]),
		]);
		if (marker === null || String(type) === "none")
			throw missing("stream or registration");
		if (String(marker) !== this.revision || String(type) !== "stream")
			throw drift("stream or registration");
	}
	async membershipRevision(client: RedisTopologyClient): Promise<number> {
		const raw = await client.sendCommand([
			"GET",
			this.addresses.membershipRevision,
		]);
		if (raw === null) throw missing("membership revision");
		const revision = Number(raw);
		if (
			!Number.isSafeInteger(revision) ||
			revision < 0 ||
			revision >= Number.MAX_SAFE_INTEGER ||
			String(raw) !== String(revision)
		)
			throw drift("membership revision");
		return revision;
	}
	async verifyRoutes(client: RedisTopologyClient): Promise<void> {
		await this.verifySeal(client);
		await this.membershipRevision(client);
		for (const partition of this.manifest.topics) {
			await this.verifyRoute(client, partition.topic);
			for (const member of partition.subscriptions) {
				await this.verifyRoute(client, member.parking);
				await this.verifyStream(client, this.addresses.replay(member.parking));
			}
		}
	}
	async verifyMember(
		client: RedisTopologyClient,
		member: ManifestSubscription,
	): Promise<string> {
		await this.verifySeal(client);
		await Promise.all([
			this.verifyRoute(client, member.topic),
			this.verifyRoute(client, member.parking),
			this.verifyStream(client, this.addresses.replay(member.parking)),
		]);
		const group = this.group(member);
		const stream = this.addresses.stream(member.topic);
		const [receipt, groups, replayGroups] = await Promise.all([
			client.sendCommand(["GET", this.addresses.specificationKey(group)]),
			client.sendCommand(["XINFO", "GROUPS", stream]),
			client.sendCommand([
				"XINFO",
				"GROUPS",
				this.addresses.replay(member.parking),
			]),
		]);
		if (
			!Array.isArray(replayGroups) ||
			replayGroups.length !== 1 ||
			String(fields(replayGroups[0]).get("name")) !== group
		)
			throw missing("exclusive member replay group");
		if (!Array.isArray(groups)) throw drift("group metadata");
		const observed = groups
			.map(fields)
			.find((g) => String(g.get("name")) === group);
		if (!observed) throw missing("group or enrollment receipt");
		return this.verifyGroupPosition(receipt, observed);
	}
	verifyGroupPosition(
		receipt: unknown,
		observed: Map<string, unknown>,
	): string {
		if (receipt === null) throw missing("enrollment receipt");
		const [revision, origin, ...extra] = String(receipt).split("/");
		if (
			revision !== this.revision ||
			extra.length ||
			compareStreamIds(
				streamId(String(observed.get("last-delivered-id"))),
				streamId(origin),
			) < 0
		)
			throw drift("group enrollment or frontier");
		return origin;
	}
}
