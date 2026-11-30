import { drift, RedisTopologyClient } from "./redis-registration";
export interface RedisAdminClient extends RedisTopologyClient {
	watch(keys: string[]): Promise<unknown>;
	unwatch(): Promise<unknown>;
	multi(): {
		addCommand(args: string[]): unknown;
		exec(): Promise<unknown>;
	};
}

const activeTransactions = new WeakSet<RedisAdminClient>();

export class RedisAdminSession {
	constructor(
		readonly client: RedisAdminClient,
		private readonly physical = client,
	) {}

	watched<T>(keys: string[], work: () => Promise<T>): Promise<T> {
		return this.exclusive(async () => {
			await this.client.watch(keys);
			try {
				return await work();
			} finally {
				await this.client.unwatch();
			}
		});
	}

	snapshot(commands: string[][]): Promise<unknown[]> {
		return this.exclusive(() => this.execute(commands));
	}

	private async exclusive<T>(work: () => Promise<T>): Promise<T> {
		if (activeTransactions.has(this.physical))
			throw drift("busy admin connection");
		activeTransactions.add(this.physical);
		try {
			return await work();
		} finally {
			activeTransactions.delete(this.physical);
		}
	}

	async execute(commands: string[][]): Promise<unknown[]> {
		const transaction = this.client.multi();
		for (const command of commands) transaction.addCommand(command);
		const result = await transaction.exec();
		if (
			!Array.isArray(result) ||
			result.length !== commands.length ||
			result.some((value) => value instanceof Error)
		)
			throw drift("transaction result");
		return result;
	}
}
