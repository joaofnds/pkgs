import { describe, expect, it } from "bun:test";
import { RedisTransactions } from "./redis-transactions";

class StubConnection {
	readonly isReady = true;

	async unwatch(): Promise<void> {}
}

describe(RedisTransactions, () => {
	it("starts a section queued by run ahead of sweep work queued before it", async () => {
		const transactions = new RedisTransactions(new StubConnection());
		const inProgress = Promise.withResolvers<void>();
		const started: string[] = [];

		const sections = [
			transactions.run(async () => {
				started.push("park in progress");
				await inProgress.promise;
			}),
			transactions.runSweepWork(async () => {
				started.push("sweep chunk");
			}),
			transactions.run(async () => {
				started.push("park");
			}),
		];
		inProgress.resolve();
		await Promise.all(sections);

		expect(started).toEqual(["park in progress", "park", "sweep chunk"]);
	});

	describe("when a wait limit aborts before the section starts", () => {
		it("rejects with the limit's reason and never runs the section", async () => {
			const transactions = new RedisTransactions(new StubConnection());
			const inProgress = Promise.withResolvers<void>();
			const waitLimit = new AbortController();
			const started: string[] = [];
			const first = transactions.run(async () => {
				started.push("in progress");
				await inProgress.promise;
			});
			const waiting = transactions.run(async () => {
				started.push("waiting");
			}, waitLimit.signal);
			const behind = transactions.run(async () => {
				started.push("behind");
			});

			waitLimit.abort(new Error("waited too long"));
			const rejection = await waiting.catch((cause: unknown) => cause);
			inProgress.resolve();
			await Promise.all([first, behind]);

			expect({ rejection, started }).toEqual({
				rejection: new Error("waited too long"),
				started: ["in progress", "behind"],
			});
		});

		it("rejects a section whose limit had aborted when it was queued", async () => {
			const transactions = new RedisTransactions(new StubConnection());
			const waitLimit = new AbortController();
			waitLimit.abort(new Error("waited too long"));
			let ran = false;

			const rejection = await transactions
				.run(async () => {
					ran = true;
				}, waitLimit.signal)
				.catch((cause: unknown) => cause);

			expect({ rejection, ran }).toEqual({
				rejection: new Error("waited too long"),
				ran: false,
			});
		});
	});

	it("leaves a section's outcome to the section once it started, though its wait limit aborts", async () => {
		const transactions = new RedisTransactions(new StubConnection());
		const inProgress = Promise.withResolvers<void>();
		const waitLimit = new AbortController();
		const running = transactions.run(async () => {
			await inProgress.promise;
			return "parked";
		}, waitLimit.signal);

		waitLimit.abort(new Error("waited too long"));
		inProgress.resolve();

		expect(await running).toBe("parked");
	});
});
