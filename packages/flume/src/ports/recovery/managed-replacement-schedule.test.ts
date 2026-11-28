import { describe, expect, test } from "bun:test";
import { FakeRecoveryTime } from "../../test-support/fake-recovery-time";
import { ManagedReplacement } from "./managed-replacement";

const requestedSeed = process.env.FLUME_RECOVERY_SEED;
const lateRetirementSeed = 29991;
const seeds =
	requestedSeed === undefined
		? [...Array.from({ length: 32 }, (_, i) => i + 1), lateRetirementSeed]
		: [Number(requestedSeed)];

describe("managed recovery schedule", () => {
	test.each(seeds)(
		"preserves physical concurrency and install authority under seed %i",
		async (seed) => {
			if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff)
				throw new RangeError("FLUME_RECOVERY_SEED must be a uint32");
			let state = seed;
			const choose = (size: number) => {
				state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
				return Math.floor((state / 2 ** 32) * size);
			};
			const nearDeadline = () => 248 + choose(5);
			const time = new FakeRecoveryTime();
			const concurrency = 1 + (seed % 2);
			const gate = new ManagedReplacement(
				{
					optionPath: "readers",
					startsPerMinute: 10,
					concurrency: 2,
					owners: 16,
				},
				{
					initialMs: 2,
					maximumMs: 2,
					concurrency,
					attemptTimeoutMs: 250,
					episodeTimeoutMs: 1000,
				},
				time,
			);
			const occupied = new Set<number>();
			const history: string[] = [];
			const violations: string[] = [];
			let finished = 0;
			let dials = 0;
			const record = (event: string) => history.push(`${time.now()} ${event}`);
			const scheduleOwner = (
				name: string,
				arrival: number,
				stopAt?: number,
			) => {
				const stop = new AbortController();
				if (stopAt !== undefined)
					time.after(stopAt, () => {
						record(`stop ${name}`);
						stop.abort();
					});
				time.after(arrival, () => {
					record(`arrive ${name}`);
					void gate
						.recover(name, stop.signal, {
							start: (signal, ms) => {
								const dial = ++dials;
								const deadline = time.now() + ms;
								const candidate = { dial, deadline, signal };
								const completion = Promise.withResolvers<typeof candidate>();
								occupied.add(dial);
								record(`start ${name}#${dial} deadline ${deadline}`);
								if (occupied.size > concurrency)
									violations.push("physical concurrency exceeded");
								if (stop.signal.aborted) violations.push("dial after stop");
								time.after(nearDeadline(), () => {
									record(`connected ${name}#${dial}`);
									completion.resolve(candidate);
								});
								return completion.promise;
							},
							install: ({ dial, deadline, signal }) => {
								record(`install ${name}#${dial}`);
								if (
									stop.signal.aborted ||
									signal.aborted ||
									time.now() >= deadline
								)
									violations.push("late install");
								if (!occupied.delete(dial))
									violations.push("install without physical ownership");
							},
							discard: ({ dial }) =>
								new Promise((resolve) => {
									record(`discard ${name}#${dial}`);
									time.after(1 + choose(9), () => {
										record(`closed ${name}#${dial}`);
										if (!occupied.delete(dial))
											violations.push("duplicate close");
										resolve();
									});
								}),
						})
						.catch((error) => {
							record(`end ${name} ${error.reason}`);
						})
						.finally(() => {
							finished++;
						});
				});
			};

			scheduleOwner("orders", 0, 1 + nearDeadline());
			scheduleOwner("invoices", choose(3), 1 + nearDeadline());
			scheduleOwner("shipments", 1 + nearDeadline());
			scheduleOwner("receipts", 1 + nearDeadline(), 2 + nearDeadline() * 2);
			await time.advance(2000);
			if (!dials) violations.push("no physical start exercised");

			const replay = `FLUME_RECOVERY_SEED=${seed} bun run nx test @joaofnds/flume --skip-nx-cache -- managed-replacement-schedule.test.ts\n${history.join("\n")}`;
			expect(
				{
					violations,
					finished,
					physical: occupied.size,
					timers: time.pendingTimers,
				},
				replay,
			).toEqual({ violations: [], finished: 4, physical: 0, timers: 0 });
		},
	);
});
