import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { WatchError } from "redis";
import { RedisTransactions } from "./redis-transactions";
import { ContendedCommits } from "./test-support/contended-commits";
import { RecordingConnection } from "./test-support/recording-connection";

describe(RedisTransactions, () => {
	const clock = new FakeClock();
	const instance = { clock, random: new FakeRandom(0.5) };

	beforeEach(() => {
		clock.reset();
	});

	it("starts a section only once the one before it ended, and clears the watch that one left first", async () => {
		const events: string[] = [];
		const transactions = new RedisTransactions(
			new RecordingConnection(events),
			instance,
		);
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
		const transactions = new RedisTransactions(
			new RecordingConnection(),
			instance,
		);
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
		const refusal = new Error("NOPERM");
		let transactions: RedisTransactions<RecordingConnection>;
		let started: string[];

		beforeEach(() => {
			const connection = new RecordingConnection();
			connection.refuseNextUnwatch(refusal);
			transactions = new RedisTransactions(connection, instance);
			started = [];
		});

		it("fails the section without running it", async () => {
			const failure = await rejectionOf(
				transactions.run(async () => {
					started.push("on a stale watch");
				}),
			);

			expect(failure).toBe(refusal);
			expect(started).toEqual([]);
		});

		it("still runs the next section", async () => {
			const failed = rejectionOf(transactions.run(async () => {}));

			await transactions.run(async () => {
				started.push("next");
			});
			await failed;

			expect(started).toEqual(["next"]);
		});
	});

	describe("when a wait limit aborts before the section starts", () => {
		it("rejects with the limit's reason and never runs the section", async () => {
			const transactions = new RedisTransactions(
				new RecordingConnection(),
				instance,
			);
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
			const rejection = await rejectionOf(waiting);
			inProgress.resolve();
			await Promise.all([first, behind]);

			expect(rejection).toBe(reason);
			expect(started).toEqual(["in progress", "behind"]);
		});

		describe("when it was queued", () => {
			it("rejects a section whose limit had aborted", async () => {
				const transactions = new RedisTransactions(
					new RecordingConnection(),
					instance,
				);
				const waitLimit = new AbortController();
				const reason = new Error("waited too long");
				waitLimit.abort(reason);
				let ran = false;

				const rejection = await rejectionOf(
					transactions.run(async () => {
						ran = true;
					}, waitLimit.signal),
				);

				expect(rejection).toBe(reason);
				expect(ran).toBe(false);
			});
		});
	});

	describe("when a wait limit aborts once the section started", () => {
		it("leaves the call's outcome to the section", async () => {
			const transactions = new RedisTransactions(
				new RecordingConnection(),
				instance,
			);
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

	describe("when another write aborts a section's transaction", () => {
		it("runs the section again behind what was queued meanwhile", async () => {
			const transactions = new RedisTransactions(
				new RecordingConnection(),
				instance,
			);
			const started: string[] = [];
			const commits = new ContendedCommits(clock, 1);
			const contended = transactions.run(() => {
				started.push("contended");
				return commits.commit();
			});
			await transactions.run(async () => {
				started.push("behind");
			});

			clock.advance(10);

			expect({ outcome: await contended, started }).toEqual({
				outcome: "committed",
				started: ["contended", "behind", "contended"],
			});
		});

		it("rejects with its wait limit's reason, without another run, once the limit aborts", async () => {
			const transactions = new RedisTransactions(
				new RecordingConnection(),
				instance,
			);
			const waitLimit = new AbortController();
			const reason = new Error("waited too long");
			let runs = 0;
			const rejection = rejectionOf(
				transactions.run(async () => {
					runs += 1;
					throw new WatchError();
				}, waitLimit.signal),
			);
			await transactions.run(async () => {});

			waitLimit.abort(reason);

			expect({ rejection: await rejection, runs }).toEqual({
				rejection: reason,
				runs: 1,
			});
		});
	});
});
