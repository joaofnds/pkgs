import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Envelope } from "../application/envelope";
import { EventId } from "../domain/event-id";
import { FakeRecoveryTime } from "../test-support/fake-recovery-time";
import { type ReplayOutcome, replayBodyHash } from "./replay-intent";
import { ReplayIntentStore } from "./replay-intent-store";

const selected = process.env.FLUME_RELAY_SEED;
function replaySeeds(input: string | undefined): number[] {
	if (input === undefined) return [1, 7, 31, 39, 113, 809, 29991];
	if (input === "sweep") return Array.from({ length: 256 }, (_, seed) => seed);
	const seed = Number(input);
	if (!/^\d+$/.test(input) || !Number.isSafeInteger(seed) || seed > 0xffffffff)
		throw new RangeError("FLUME_RELAY_SEED must be a uint32 or sweep");
	return [seed];
}
test.each(replaySeeds(selected))(
	"preserves per-intent reservations and native concurrency through seeded result races %i",
	async (seed) => {
		let state = seed;
		function choose(count: number) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * count);
		}
		const directory = mkdtempSync(join(tmpdir(), "flume-relay-schedule-"));
		try {
			const clock = new FakeRecoveryTime();
			const relayTime = {
				now: clock.now,
				monotonicNow: clock.now,
				random: clock.random,
				after: clock.after.bind(clock),
			};
			const store = ReplayIntentStore.open(
				directory,
				{
					maxAttempts: 3,
					attemptDeadlineMs: 100,
					episodeMs: 1000,
					retryDelay: { initialMs: 150, maximumMs: 240 },
				},
				relayTime,
			);
			const contender = ReplayIntentStore.open(directory, undefined, relayTime);
			const attempts = new Map<string, number>();
			const occupied = new Set<string>();
			const eligible = new Map<string, number>();
			const requests = new Map<string, string>();
			const possible = new Set<string>();
			const last = new Map<string, ReplayOutcome>();
			const history: string[] = [];
			const violations: string[] = [];
			const calls: Promise<number>[] = [];
			for (const value of ["one", "two", "three"]) {
				const eventId = new EventId({ producer: "relay-model", value });
				const body = new Envelope({
					id: eventId,
					dispatchedAt: new Date(0),
					payload: Uint8Array.of(1),
				}).toBytes();
				const intent = store.accept(
					{
						eventId: eventId.key(),
						episode: value,
						destination: "jobs",
						bodyHash: replayBodyHash(body),
						requestId: value,
					},
					body,
				);
				attempts.set(intent.id, 0);
				eligible.set(intent.id, 0);
				requests.set(intent.id, value);
			}
			for (let at = 0; at < 1200; at += 10 + choose(10)) {
				const caller = choose(3) ? store : contender;
				clock.after(at, () => {
					clock.sample = choose(100) / 100;

					calls.push(
						caller.relay((attempt) =>
							attempt.submit(() => {
								const id = attempt.id;
								const previous = attempts.get(id);
								if (previous === undefined)
									throw new Error(
										`unexpected replay intent: ${id}, seed ${seed}`,
									);
								const count = previous + 1;
								const nextEligible = eligible.get(id) ?? Infinity;
								const started = clock.now();
								const result: ReplayOutcome =
									choose(3) === 0 ? "unknown" : "rejected";
								const responseMs = 60 + choose(90);
								const retirementMs = responseMs + choose(40);
								history.push(
									`${started}: ${requests.get(id)} reservation ${count}, reply ${result} at +${responseMs}, retired at +${retirementMs}`,
								);
								if (
									count > 3 ||
									nextEligible > started ||
									1000 <= started ||
									occupied.has(id) ||
									occupied.size >= 2
								)
									violations.push("unauthorized native submission");
								const nominal = count === 1 ? 150 : 240;
								const half = nominal / 2;
								eligible.set(
									id,
									started + half + Math.floor(clock.sample * (half + 1)),
								);
								attempts.set(id, count);
								occupied.add(id);
								const outcome = new Promise<ReplayOutcome>((resolve) =>
									clock.after(responseMs, () => resolve(result)),
								);
								const retired = new Promise<void>((resolve) =>
									clock.after(retirementMs, () => {
										occupied.delete(id);
										resolve();
									}),
								);
								const observed =
									responseMs >= Math.min(100, 1000 - started)
										? "unknown"
										: result;
								if (observed === "unknown") possible.add(id);
								last.set(id, observed);
								return { outcome, retired };
							}),
						),
					);
				});
			}
			await clock.advance(1500);
			await Promise.all(calls);
			const trace = `FLUME_RELAY_SEED=${seed}\n${history.join("\n")}`;
			expect(violations, trace).toEqual([]);
			expect(occupied.size, trace).toBe(0);
			expect(clock.pendingTimers, trace).toBe(0);
			for (const intent of store.page()) {
				expect(intent, trace).toMatchObject({
					state: "exhausted",
					attempts: attempts.get(intent.id),
					possiblePublication: possible.has(intent.id),
					lastOutcome: last.get(intent.id),
				});
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
