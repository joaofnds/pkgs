import { describe, expect, it } from "bun:test";
import { RedisTransactions } from "./redis-transactions";

class RecordingConnection {
	readonly isReady = true;
	private readonly refusals: Error[] = [];

	constructor(private readonly events: string[] = []) {}

	refuseNextUnwatch(refusal: Error): void {
		this.refusals.push(refusal);
	}

	async unwatch(): Promise<void> {
		const refusal = this.refusals.shift();
		if (refusal !== undefined) throw refusal;

		this.events.push("unwatched");
	}
}

describe(RedisTransactions, () => {
	it("starts a section only once the one before it ended, and clears the watch that one left first", async () => {
		const events: string[] = [];
		const transactions = new RedisTransactions(new RecordingConnection(events));
		const inProgress = Promise.withResolvers<void>();

		const sections = [
			transactions.run(async () => {
				events.push("first started");
				await inProgress.promise;
				events.push("first ended");
			}),
			transactions.run(async () => {
				events.push("second started");
			}),
		];
		inProgress.resolve();
		await Promise.all(sections);

		expect(events).toEqual([
			"unwatched",
			"first started",
			"first ended",
			"unwatched",
			"second started",
		]);
	});

	it("starts a park or record write ahead of sweep work queued before it", async () => {
		const transactions = new RedisTransactions(new RecordingConnection());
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

	describe("when the watch an earlier section left cannot be cleared", () => {
		it("fails the section without running it, and still runs the next", async () => {
			const connection = new RecordingConnection();
			const transactions = new RedisTransactions(connection);
			const refusal = new Error("NOPERM");
			const started: string[] = [];
			connection.refuseNextUnwatch(refusal);

			const failed = transactions
				.run(async () => {
					started.push("on a stale watch");
				})
				.catch((cause: unknown) => cause);
			const next = transactions.run(async () => {
				started.push("next");
			});
			await next;

			expect(await failed).toBe(refusal);
			expect(started).toEqual(["next"]);
		});
	});

	describe("when a wait limit aborts before the section starts", () => {
		it("rejects with the limit's reason and never runs the section", async () => {
			const transactions = new RedisTransactions(new RecordingConnection());
			const inProgress = Promise.withResolvers<void>();
			const waitLimit = new AbortController();
			const reason = new Error("waited too long");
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

			waitLimit.abort(reason);
			const rejection = await waiting.catch((cause: unknown) => cause);
			inProgress.resolve();
			await Promise.all([first, behind]);

			expect(rejection).toBe(reason);
			expect(started).toEqual(["in progress", "behind"]);
		});

		it("rejects a section whose limit had aborted when it was queued", async () => {
			const transactions = new RedisTransactions(new RecordingConnection());
			const waitLimit = new AbortController();
			const reason = new Error("waited too long");
			waitLimit.abort(reason);
			let ran = false;

			const rejection = await transactions
				.run(async () => {
					ran = true;
				}, waitLimit.signal)
				.catch((cause: unknown) => cause);

			expect(rejection).toBe(reason);
			expect(ran).toBe(false);
		});
	});

	describe("when a wait limit aborts once the section started", () => {
		it("leaves the call's outcome to the section", async () => {
			const transactions = new RedisTransactions(new RecordingConnection());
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
});
