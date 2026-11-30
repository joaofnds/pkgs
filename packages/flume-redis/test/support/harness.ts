import {
	DeliveryMode,
	ManifestSubscription,
	ManifestSubscriptionInput,
	ManifestTopicInput,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { Throughput } from "@joaofnds/throughput";
import { createClient, RESP_TYPES } from "redis";
import { ignoreSocketErrors } from "../../src/clients";
import {
	BrokerProbe,
	RedisStreamsBroker,
	RedisStreamsBrokerOptions,
	RedisTopologyAdmin,
	ResolvedOptions,
} from "../../src/index";
import { resolveReclaim } from "../../src/options";
import { RedisAddresses } from "../../src/redis-addresses";
import { RedisRegistration } from "../../src/redis-registration";
import { REDIS_URL } from "./endpoint";
import { runtimeUser } from "./runtime-user";

export { REDIS_URL };

const TEST_RECLAIM = {
	interval: 250,
	minIdleTime: 30000,
	throughputThreshold: 1_000_000,
};

function maintClient() {
	const client = createClient({ url: REDIS_URL, RESP: 2 }).withTypeMapping({
		[RESP_TYPES.BLOB_STRING]: Buffer,
	});
	ignoreSocketErrors(client);

	return client;
}

export function fixtureManifest(
	topics: readonly ManifestTopicInput[] = [
		{ name: "orders", subscriptions: [] },
	],
	generation: string = crypto.randomUUID(),
): TopologyManifest {
	return new TopologyManifest({ generation, topics });
}
// Disconnected constructor and dial-failure tests cannot obtain a broker receipt.
export function disconnectedOptions(manifest = fixtureManifest()) {
	return {
		manifest,
		registration: new RedisRegistration(
			manifest,
			"offline-fixture",
			resolveReclaim(),
		).receipt,
	};
}
export type FixtureOptions = Partial<RedisStreamsBrokerOptions> & {
	readonly topics?: readonly ManifestTopicInput[];
	readonly generation?: string;
	readonly members?: readonly ManifestSubscriptionInput[];
	readonly broadcastMember?: ManifestSubscription;
	readonly predecessor?: BrokerHarness;
};
export class BrokerHarness {
	private constructor(
		readonly broker: RedisStreamsBroker,
		readonly maint: ReturnType<typeof maintClient>,
		readonly addresses: RedisAddresses,
		readonly manifest: TopologyManifest,
		readonly registration: Awaited<
			ReturnType<RedisTopologyAdmin["provisionRoutes"]>
		>,
		private readonly revoke?: () => Promise<void>,
		private readonly issuance?: string,
	) {}

	static async start(
		overrides: FixtureOptions = {},
		probe?: BrokerProbe,
		throughput?: () => Throughput,
	): Promise<BrokerHarness> {
		const maint = maintClient();
		await maint.connect();
		let revoke: (() => Promise<void>) | undefined;
		try {
			const manifest =
				overrides.manifest ??
				fixtureManifest(
					overrides.topics ?? [
						{ name: "orders", subscriptions: overrides.members ?? [] },
					],
					overrides.generation,
				);
			const reclaim = overrides.reclaim ?? TEST_RECLAIM;
			const admin = new RedisTopologyAdmin(
				maint,
				manifest,
				overrides.registration?.authority ?? crypto.randomUUID(),
				reclaim,
			);
			const registration = await admin.provisionRoutes();
			for (const { subscriptions } of manifest.topics)
				for (const member of subscriptions)
					await admin.enroll(member, await admin.captureFrontier(member));
			const broadcast = manifest.topics
				.flatMap((part) => part.subscriptions)
				.filter((member) => member.instanceId !== undefined);
			const member =
				overrides.broadcastMember ??
				(overrides.instanceId === undefined
					? broadcast.length === 1
						? broadcast[0]
						: undefined
					: broadcast.find((m) => m.instanceId === overrides.instanceId));
			const predecessor = (await overrides.predecessor?.retire()) ?? null;
			const user = member
				? await runtimeUser(
						maint,
						manifest,
						registration,
						reclaim,
						member,
						predecessor,
					)
				: undefined;
			revoke = user?.close;
			const broker = new RedisStreamsBroker(
				{
					redis: { url: REDIS_URL },
					readTimeout: 100,
					reclaim: TEST_RECLAIM,
					...overrides,
					...(user
						? {
								redis: {
									url: REDIS_URL,
									...overrides.redis,
									username: user.username,
									password: user.password,
								},
								broadcastGrants: user.grants,
							}
						: {}),
					manifest,
					registration,
				},
				probe,
				throughput,
			);
			await broker.connect();
			return new BrokerHarness(
				broker,
				maint,
				new RedisAddresses(manifest.generation),
				manifest,
				registration,
				revoke,
				user?.grants[0]?.issuanceId,
			);
		} catch (error) {
			try {
				await revoke?.();
			} finally {
				await maint.close();
			}
			throw error;
		}
	}

	async stop(): Promise<void> {
		try {
			await this.broker.close();
		} finally {
			try {
				await this.revoke?.();
			} finally {
				await this.maint.close();
			}
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.stop();
	}

	private async retire(): Promise<string> {
		await this.broker.close();
		await this.revoke?.();
		if (this.issuance === undefined)
			throw new Error("the predecessor harness runs no broadcast member");

		return this.issuance;
	}

	async makePendingEligible(stream: string, group: string): Promise<void> {
		const key = this.stream(stream);
		const pending = await this.maint.xPendingRange(key, group, "-", "+", 512);
		await Promise.all(
			pending.map((entry) =>
				this.maint.sendCommand([
					"XCLAIM",
					key,
					group,
					entry.consumer,
					"0",
					entry.id,
					"IDLE",
					"120000",
					"JUSTID",
				]),
			),
		);
	}

	async pendingCount(
		stream: string,
		group: string,
		id: string,
	): Promise<number> {
		const pending = await this.maint.xPendingRange(
			this.stream(stream),
			group,
			id,
			id,
			1,
		);
		return pending.length > 0 ? pending[0].deliveriesCounter : 0;
	}

	async clientIds(name: string): Promise<string[]> {
		const lines = await this.clientList();
		return lines.filter((line) => line.includes(`name=${name}`)).flatMap(idOf);
	}

	async idsByLastCommand(name: string, command: string): Promise<string[]> {
		const lines = await this.clientList();
		return lines
			.filter(
				(line) =>
					line.includes(`name=${name}`) && line.includes(`cmd=${command}`),
			)
			.flatMap(idOf);
	}

	async killNamedClients(name: string): Promise<number> {
		return this.killClients(await this.clientIds(name));
	}

	async killClients(ids: readonly string[]): Promise<number> {
		for (const id of ids) {
			await this.maint.sendCommand(["CLIENT", "KILL", "ID", id]);
		}

		return ids.length;
	}

	stream(topic: string | Topic): string {
		return this.addresses.stream(
			typeof topic === "string" ? new Topic(topic) : topic,
		);
	}

	group(
		topic: string,
		name: string,
		{ namespace, instanceId }: { namespace?: string; instanceId?: string } = {},
	): string {
		return this.addresses.group(
			{
				topic: new Topic(topic),
				name,
				namespace,
				delivery:
					instanceId === undefined
						? DeliveryMode.Competing
						: DeliveryMode.Broadcast,
			},
			instanceId ?? "",
		);
	}

	async streamLength(stream: string | Topic): Promise<number> {
		return this.maint.xLen(this.stream(stream));
	}

	async destroyConsumerGroup(stream: string, group: string): Promise<void> {
		await this.maint.xGroupDestroy(this.stream(stream), group);
	}

	async groupNames(stream: string): Promise<string[]> {
		const groups = await this.maint.xInfoGroups(this.stream(stream));
		return groups.map((group) => String(group.name));
	}

	async keyExists(key: string): Promise<boolean> {
		return (await this.maint.exists(key)) > 0;
	}

	async entries(
		stream: string | Topic,
	): Promise<Array<{ id: string; payload: Buffer }>> {
		const range = await this.maint.xRange(this.stream(stream), "-", "+");
		return (range ?? []).map((entry) => ({
			id: entry.id.toString(),
			payload: entry.message.payload,
		}));
	}

	private async clientList(): Promise<string[]> {
		return String(await this.maint.sendCommand(["CLIENT", "LIST"])).split("\n");
	}
}

export type { ResolvedOptions };

function idOf(clientListLine: string): string[] {
	const id = clientListLine.match(/^id=(\d+)/)?.[1];
	return id === undefined ? [] : [id];
}
