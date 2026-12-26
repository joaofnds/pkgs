import { Clock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { FlumeInstance } from "@joaofnds/flume/adapter";

import { RedisClient } from "./redis-client";

export interface NamedConnection {
	readonly id: number;
	readonly name: string;
}

export class ServerConnections {
	constructor(
		private readonly client: RedisClient,
		private readonly clock: Clock,
	) {}

	async of(instanceId: string): Promise<NamedConnection[]> {
		const clients = await this.client.clientList();
		return clients
			.filter(({ name }) => name.startsWith(`flume:${instanceId}:`))
			.map(({ id, name }) => ({ id, name }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	async untilOpen(
		instanceId: string,
		count: number,
	): Promise<NamedConnection[]> {
		await pollUntil(
			`${count} connections are open`,
			async () => {
				const connections = await this.of(instanceId);
				return connections.length === count;
			},
			5_000,
			this.clock,
		);
		return this.of(instanceId);
	}

	async namesOf(instanceId: string): Promise<string[]> {
		const connections = await this.of(instanceId);
		return connections.map(({ name }) => name);
	}

	async idsNamed(name: string): Promise<number[]> {
		const clients = await this.client.clientList();
		return clients.filter((client) => client.name === name).map(({ id }) => id);
	}

	async idNamed(name: string): Promise<number> {
		const [id] = await this.idsNamed(name);
		if (id === undefined) throw new Error(`no connection is named ${name}`);

		return id;
	}

	async readingIdOf(instance: FlumeInstance): Promise<number> {
		const connections = await this.of(instance.id);
		const reader = connections.find(({ name }) =>
			name.startsWith(`flume:${instance.id}:read:`),
		);
		if (reader === undefined) {
			throw new Error(`${instance.id} has no reading connection`);
		}

		return reader.id;
	}

	async untilDialledAgain(
		name: string,
		{
			before,
			withinMs,
		}: { readonly before: readonly number[]; readonly withinMs: number },
	): Promise<void> {
		await pollUntil(
			`${name} is dialled again`,
			async () => {
				const ids = await this.idsNamed(name);
				return ids.length > 0 && ids.every((id) => !before.includes(id));
			},
			withinMs,
			this.clock,
		);
	}

	async untilReadWaits(
		instance: FlumeInstance,
		apartFrom: readonly number[] = [],
	): Promise<void> {
		await pollUntil(
			"a read waits on the server",
			async () => {
				const readers = await this.waitingReaderIdsOf(instance.id);
				return readers.some((id) => !apartFrom.includes(id));
			},
			15_000,
			this.clock,
		);
	}

	async untilNoReadWaits(instanceId: string): Promise<void> {
		await pollUntil(
			"no read waits on the server",
			async () => {
				const readers = await this.waitingReaderIdsOf(instanceId);
				return readers.length === 0;
			},
			5_000,
			this.clock,
		);
	}

	async untilEmitWaitsForReplicas(): Promise<void> {
		await pollUntil(
			"an emit waits for its replicas",
			async () => {
				const clients = await this.client.clientList();
				return clients.some(
					({ name, flags, cmd }) =>
						/^flume:.*:publish(:\d+)?$/.test(name) &&
						flags.includes("b") &&
						cmd === "wait",
				);
			},
			5_000,
			this.clock,
		);
	}

	async kill(id: number): Promise<void> {
		await this.client.clientKill({ filter: "ID", id });
	}

	async waitingReaderIdsOf(instanceId: string): Promise<number[]> {
		const clients = await this.client.clientList();
		return clients
			.filter(
				({ name, flags }) =>
					name.startsWith(`flume:${instanceId}:read:`) && flags.includes("b"),
			)
			.map(({ id }) => id);
	}
}
