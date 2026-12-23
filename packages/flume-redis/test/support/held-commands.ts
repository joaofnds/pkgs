import { FaultProxy } from "@joaofnds/flume-test-support";

export class HeldCommands {
	constructor(
		private readonly proxy: FaultProxy,
		private readonly command: string,
	) {}

	async whileHeld<T>(
		nth: number,
		write: () => Promise<unknown>,
		act: () => Promise<T>,
	): Promise<T> {
		let reached = this.proxy.stallOn(this.command);
		const outcome = act();

		for (let passed = 1; passed < nth; passed += 1) {
			await reached;
			this.proxy.resume();
			reached = this.proxy.stallOn(this.command);
		}

		await reached;
		await this.releaseAfter(write);

		return outcome;
	}

	async whileEveryHeld<T>(
		write: () => Promise<unknown>,
		act: () => Promise<T>,
	): Promise<{
		readonly outcome: PromiseSettledResult<T>;
		readonly held: number;
	}> {
		const settled = Promise.allSettled([act()]).then(([outcome]) => outcome);
		let held = 0;

		while (await this.anotherHeldBefore(settled)) {
			held += 1;
			await this.releaseAfter(write);
		}

		this.proxy.resume();

		return { outcome: await settled, held };
	}

	private anotherHeldBefore(settled: Promise<unknown>): Promise<boolean> {
		return Promise.race([
			this.proxy.stallOn(this.command).then(() => true),
			settled.then(() => false),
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
