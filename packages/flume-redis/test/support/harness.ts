import {
	DEFAULT_TOPOLOGY_GENERATION,
	DeliveryMode,
	Topic,
} from "@joaofnds/flume";
import { Throughput } from "@joaofnds/throughput";
import { createClient, RESP_TYPES } from "redis";
import { ignoreSocketErrors } from "../../src/clients";
import {
	BrokerProbe,
	RedisStreamsBroker,
	RedisStreamsBrokerOptions,
	ResolvedOptions,
} from "../../src/index";
import { RedisAddresses } from "../../src/redis-addresses";

export const REDIS_URL = "redis://localhost:6381";

const TEST_RECLAIM = {
	interval: 50,
	minIdleTime: 50,
	throughputThreshold: 1_000_000,
};

function maintClient() {
	const client = createClient({ url: REDIS_URL, RESP: 2 }).withTypeMapping({
		[RESP_TYPES.BLOB_STRING]: Buffer,
	});
	ignoreSocketErrors(client);

	return client;
}

export class BrokerHarness {
	private constructor(
		readonly broker: RedisStreamsBroker,
		readonly maint: ReturnType<typeof maintClient>,
		readonly addresses: RedisAddresses,
	) {}

	static async start(
		overrides: Partial<RedisStreamsBrokerOptions> = {},
		probe?: BrokerProbe,
		throughput?: () => Throughput,
	): Promise<BrokerHarness> {
		const maint = maintClient();
		await maint.connect();

		const broker = new RedisStreamsBroker(
			{
				redis: { url: REDIS_URL },
				readTimeout: 100,
				reclaim: TEST_RECLAIM,
				...overrides,
			},
			probe,
			throughput,
		);
		await broker.connect();
		return new BrokerHarness(
			broker,
			maint,
			new RedisAddresses(overrides.generation ?? DEFAULT_TOPOLOGY_GENERATION),
		);
	}

	async stop(): Promise<void> {
		await this.broker.close();
		await this.maint.close();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.stop();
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

	async provision(topic: Topic | string): Promise<void> {
		await this.maint.xGroupCreate(
			this.stream(topic),
			"fixture-inspector",
			"0",
			{ MKSTREAM: true },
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

	async seedOrphanBroadcastGroup(
		stream: string,
		group: string,
		startId = "0",
	): Promise<void> {
		try {
			await this.maint.xGroupCreate(this.stream(stream), group, startId, {
				MKSTREAM: true,
			});
		} catch (error) {
			if (!(error instanceof Error) || !error.message.includes("BUSYGROUP")) {
				throw error;
			}
		}
		await this.maint.sAdd(
			this.addresses.registryKey(this.stream(stream)),
			group,
		);
	}

	async registryMembers(stream: string): Promise<string[]> {
		const members = await this.maint.sMembers(
			this.addresses.registryKey(this.stream(stream)),
		);
		return members.map((member) => String(member));
	}

	async corruptBroadcastRegistry(stream: string): Promise<void> {
		const key = this.addresses.registryKey(this.stream(stream));
		await this.maint.del(key);
		await this.maint.set(key, "not-a-set");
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
