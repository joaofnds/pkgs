import { FaultProxy } from "@joaofnds/flume-test-support";

/** On the held sweep's connection only a chunk's transaction carries an XTRIM, so stalling on one holds a chunk before its EXEC reaches the server. */
export class HeldChunks {
	constructor(private readonly proxy: FaultProxy) {}

	async whileHeld<T>(
		chunk: number,
		write: () => Promise<unknown>,
		sweep: () => Promise<T>,
	): Promise<T> {
		let reached = this.proxy.stallOn("XTRIM");
		const swept = sweep();

		for (let passed = 1; passed < chunk; passed += 1) {
			await reached;
			this.proxy.resume();
			reached = this.proxy.stallOn("XTRIM");
		}

		await reached;
		await this.releaseAfter(write);

		return swept;
	}

	async whileEveryHeld<T>(
		write: () => Promise<unknown>,
		sweep: () => Promise<T>,
	): Promise<{
		readonly outcome: PromiseSettledResult<T>;
		readonly held: number;
	}> {
		const swept = Promise.allSettled([sweep()]).then(([outcome]) => outcome);
		let held = 0;

		while (await this.anotherHeldBefore(swept)) {
			held += 1;
			await this.releaseAfter(write);
		}

		this.proxy.resume();

		return { outcome: await swept, held };
	}

	private anotherHeldBefore(swept: Promise<unknown>): Promise<boolean> {
		return Promise.race([
			this.proxy.stallOn("XTRIM").then(() => true),
			swept.then(() => false),
		]);
	}

	private async releaseAfter(write: () => Promise<unknown>): Promise<void> {
		try {
			await write();
		} finally {
			this.proxy.resume();
		}
	}
}
