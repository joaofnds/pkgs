import {
	type ManifestSubscription,
	type TopologyManifest,
	validateAddressPart,
} from "@joaofnds/flume";
import { DeploymentJournal, GenerationCutover } from "@joaofnds/flume/operator";
import { type ReclaimOptions, resolveReclaim } from "./options";
import {
	type RedisAdminClient,
	RedisAdminSession,
} from "./redis-admin-session";
import {
	drift,
	fields,
	RedisRegistration,
	type RedisTopologyReceipt,
	sameReceipt,
	streamId,
} from "./redis-registration";

export interface RedisRetirementConnections {
	readonly writer: string;
	readonly endpoints: Readonly<Record<string, RedisAdminClient>>;
}

export type RedisConsumerRetirement =
	| { readonly state: "absent" }
	| {
			readonly state: "retained";
			readonly route: "live" | "replay";
			readonly pending: string;
	  };

interface ConsumerTarget {
	authority: string;
	generation: string;
	revision: string;
	successor: string;
	member: string;
	stream: string;
	group: string;
	consumer: string;
	enrolledAt: string;
	membershipRevision: number;
}

export class RedisRetirementOperator {
	private readonly registration: RedisRegistration;
	private readonly writer: RedisAdminClient;
	private readonly session: RedisAdminSession;
	private readonly endpoints: readonly [string, RedisAdminClient][];
	constructor(
		private readonly journal: DeploymentJournal,
		private readonly cutover: GenerationCutover,
		connections: RedisRetirementConnections,
		manifest: TopologyManifest,
		receipt: RedisTopologyReceipt,
		reclaim?: Partial<ReclaimOptions>,
	) {
		this.registration = RedisRegistration.bind(
			manifest,
			receipt,
			resolveReclaim(reclaim),
		);
		this.endpoints = Object.entries(connections.endpoints).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		if (!Object.hasOwn(connections.endpoints, connections.writer))
			throw drift("retirement writer");
		this.writer = connections.endpoints[connections.writer];
		this.session = new RedisAdminSession(this.writer);
	}

	async retireConsumer(
		member: ManifestSubscription,
		consumer: string,
		successor: string,
		expectedRevision: number,
	): Promise<RedisConsumerRetirement> {
		validateAddressPart(consumer, "redis.retirement.consumer");
		validateAddressPart(successor, "redis.retirement.successor");
		const { receipt, manifest, addresses } = this.registration;
		const group = this.registration.group(member),
			stream = addresses.stream(member.topic),
			replay = addresses.replay(member.parking);
		const target = JSON.stringify([
			manifest.generation,
			member.parking.key(),
			consumer,
		]);
		const inspect = async (): Promise<ConsumerTarget> => {
			await this.cutover.verifyRetired(manifest.generation, successor);
			const activation = this.journal.receipt("generation.activate", successor);
			const routes = this.journal.receipt("redis.routes", manifest.generation);
			const enrolledAt = this.journal.receipt(
				"redis.enroll",
				JSON.stringify([manifest.generation, member.parking.key()]),
			);
			if (
				!activation ||
				!routes ||
				!enrolledAt ||
				this.journal.status().authority !== receipt.authority
			)
				throw drift("retirement authority or enrollment");
			if (!sameReceipt(receipt, JSON.parse(routes)))
				throw drift("retirement route receipt");
			if (
				JSON.stringify(this.endpoints.map(([name]) => name)) !==
				JSON.stringify(JSON.parse(activation).intent.endpoints)
			)
				throw drift("incomplete retirement endpoint inventory");
			const membershipRevision = await this.registration.membershipRevision(
				this.writer,
			);
			const processIds = new Set<string>();
			let controller: string | undefined;
			for (const [, client] of this.endpoints) {
				const server = String(await client.sendCommand(["INFO", "server"]));
				const id = /^run_id:([a-f0-9]+)\r?$/m.exec(server)?.[1];
				if (!id || processIds.has(id))
					throw drift("retirement requires distinct native endpoints");
				processIds.add(id);
				if (
					(await this.registration.verifyMember(client, member)) !==
						enrolledAt ||
					(await this.registration.membershipRevision(client)) !==
						membershipRevision
				)
					throw drift("retirement enrollment changed");
				const groups = await client.sendCommand(["XINFO", "GROUPS", stream]);
				const declared = manifest
					.partition(member.topic)
					.subscriptions.map((m) => this.registration.group(m))
					.sort();
				if (
					!Array.isArray(groups) ||
					JSON.stringify(
						groups.map((row) => String(fields(row).get("name"))).sort(),
					) !== JSON.stringify(declared)
				)
					throw drift("retirement membership differs");
				await this.requireReadFence(client, replay, group, consumer);
				const observed = await this.requireReadFence(
					client,
					stream,
					group,
					consumer,
				);
				if (controller !== undefined && controller !== observed)
					throw drift("retirement controllers differ");
				controller = observed;
			}
			return {
				...receipt,
				successor,
				member: member.parking.key(),
				stream,
				group,
				consumer,
				enrolledAt,
				membershipRevision,
			};
		};
		const submit = async (saved: string) => {
			const intent = JSON.parse(saved) as ConsumerTarget;
			return this.session.watched(
				[
					stream,
					addresses.seal,
					addresses.membershipRevision,
					addresses.routeKey(stream),
					replay,
					addresses.routeKey(replay),
					addresses.specificationKey(group),
				],
				async () => {
					const current = await inspect();
					if (JSON.stringify(current) !== JSON.stringify(intent))
						throw drift("retirement target changed");
					for (const key of [stream, replay]) {
						const pending = await this.writer.sendCommand([
							"XPENDING",
							key,
							group,
							"-",
							"+",
							"1",
							consumer,
						]);
						if (!Array.isArray(pending) || pending.length > 1)
							throw drift("retirement pending observation");
						if (pending.length) {
							const row = pending[0];
							if (
								!Array.isArray(row) ||
								row.length !== 4 ||
								row[1] !== consumer
							)
								throw drift("retirement pending owner");
							return JSON.stringify({
								state: "retained",
								route: key === stream ? "live" : "replay",
								pending: streamId(row[0]),
							});
						}
					}
					const removed = await this.session.execute(
						[stream, replay].map((key) => [
							"XGROUP",
							"DELCONSUMER",
							key,
							group,
							consumer,
						]),
					);
					if (removed.some((count) => count !== 0))
						throw drift("retirement lost its reader fence");
					return JSON.stringify({ state: "absent" });
				},
			);
		};
		const result = await this.journal.execute(
			{
				kind: "redis.retire-consumer",
				target,
				contract: JSON.stringify([receipt.revision, successor]),
				expectedRevision,
			},
			{
				capture: async () => JSON.stringify(await inspect()),
				apply: submit,
				reconcile: submit,
			},
		);
		const receiptResult = JSON.parse(result);
		if (receiptResult.state === "retained" && receiptResult.route === undefined)
			return { ...receiptResult, route: "live" };

		return receiptResult;
	}

	private async requireReadFence(
		client: RedisAdminClient,
		stream: string,
		group: string,
		consumer: string,
	) {
		const users = await client.sendCommand(["ACL", "USERS"]);
		const controller = await client.sendCommand(["ACL", "WHOAMI"]);
		if (
			typeof controller !== "string" ||
			!Array.isArray(users) ||
			users.length > 256 ||
			!users.includes(controller)
		)
			throw drift("unverified retirement ACL inventory");
		const commands = [
			[
				"XREADGROUP",
				"GROUP",
				group,
				consumer,
				"COUNT",
				"1",
				"STREAMS",
				stream,
				">",
			],
			["XAUTOCLAIM", stream, group, consumer, "0", "0-0", "COUNT", "1"],
			["XCLAIM", stream, group, consumer, "0", "1-0"],
		];
		for (const user of users) {
			if (user === controller) continue;
			if (typeof user !== "string")
				throw drift("unverified retirement principal");
			for (const command of commands) {
				const result = await client.sendCommand([
					"ACL",
					"DRYRUN",
					user,
					...command,
				]);
				const deniedCommand = `User ${user} has no permissions to run the '${command[0].toLowerCase()}' command`;
				const deniedKey = `User ${user} has no permissions to access the '${stream}' key`;
				if (result !== deniedCommand && result !== deniedKey)
					throw drift(
						"a principal can still read the retired group or its permissions are unverified",
					);
			}
		}
		return controller;
	}
}
