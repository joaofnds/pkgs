import { beforeEach, describe, expect, it } from "bun:test";

import { PublishRefusedError } from "../ports/publish-refused-error";
import { anError } from "../test-support/an-error";
import { EarlyWakingClock } from "../test-support/early-waking-clock";
import { elapse } from "../test-support/elapse";
import { failedEmit } from "../test-support/failed-emit";
import { microtasks } from "../test-support/microtasks";
import { neverReturns } from "../test-support/never-returns";
import { outcomeOf } from "../test-support/outcome-of";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { OutageBuffer } from "./outage-buffer";

describe(OutageBuffer, () => {
	const MIB = 1024 * 1024;
	const holdMs = 60_000;
	let clock: FakeClock;
	let buffer: OutageBuffer;

	beforeEach(() => {
		clock = new FakeClock();
		buffer = new OutageBuffer({ holdMs, clock, random: new FakeRandom(0) });
	});

	it("holds 10,000 emits at once", async () => {
		const settling = Array.from({ length: 10_001 }, () =>
			settlesWithinATurn(buffer.hold(failedEmit())),
		);

		const settled = await Promise.all(settling);

		expect({ last: settled[9_999], next: settled[10_000] }).toEqual({
			last: false,
			next: true,
		});
	});

	it("holds 16 MiB at once", async () => {
		const settling = [16 * MIB, 1].map((bytes) =>
			settlesWithinATurn(buffer.hold(failedEmit({ bytes }))),
		);

		const [filling, next] = await Promise.all(settling);

		expect({ filling, next }).toEqual({ filling: false, next: true });
	});

	it.each([
		{ fraction: 0, delayMs: 800 },
		{ fraction: 0.5, delayMs: 900 },
	])(
		"sends an emit again $delayMs ms after it failed for a random fraction of $fraction",
		async ({ fraction, delayMs }) => {
			const spread = new OutageBuffer({
				holdMs,
				clock,
				random: new FakeRandom(fraction),
			});
			const held = spread.hold(failedEmit({ resend: () => Promise.resolve() }));

			await elapse(clock, delayMs - 1);
			const early = await settlesWithinATurn(held);
			await elapse(clock, 1);

			expect({ early, inTime: await settlesWithinATurn(held) }).toEqual({
				early: false,
				inTime: true,
			});
		},
	);

	it("leaves no timer behind once each emit it held is stored", async () => {
		const held = buffer.hold(failedEmit({ resend: () => Promise.resolve() }));

		await elapse(clock, 1_000);
		await held;

		expect(clock.pendingTimers).toBe(0);
	});

	it.each(Array.from({ length: 12 }, (_, index) => index))(
		"sends an emit again that failed %p microtasks after it was empty",
		async (count) => {
			const stored = failedEmit({ resend: () => Promise.resolve() });
			const emptying = buffer.hold(stored);
			await elapse(clock, 0);
			clock.advance(1_000);
			await emptying;
			await microtasks(count);

			const next = buffer.hold(stored);
			await elapse(clock, 1_000);

			expect(await settlesWithinATurn(next)).toBe(true);
		},
	);

	describe("when it is full", () => {
		it("refuses an emit with the failure the outage gave it", async () => {
			void buffer.hold(failedEmit({ bytes: 16 * MIB }));

			const refusal = await rejectionOf(buffer.hold(failedEmit()));

			expect(refusal).toEqual(
				anError(PublishRefusedError, { reason: "disconnected" }),
			);
		});

		it("holds emits again once what filled it is stored", async () => {
			const filling = buffer.hold(
				failedEmit({ bytes: 16 * MIB, resend: () => Promise.resolve() }),
			);
			await elapse(clock, 1_000);
			await filling;

			const next = buffer.hold(failedEmit({ bytes: 16 * MIB }));

			expect(await settlesWithinATurn(next)).toBe(false);
		});

		it("holds emits again once what filled it has expired", async () => {
			const filling = rejectionOf(buffer.hold(failedEmit({ bytes: 16 * MIB })));
			await elapse(clock, holdMs);
			await filling;

			const next = buffer.hold(failedEmit({ bytes: 16 * MIB }));

			expect(await settlesWithinATurn(next)).toBe(false);
		});
	});

	describe("when its time runs out a moment early while an emit is being sent again", () => {
		it("rejects that emit once the attempt fails", async () => {
			const early = new EarlyWakingClock();
			const buffered = new OutageBuffer({
				holdMs,
				clock: early,
				random: new FakeRandom(0),
			});
			const attempt = Promise.withResolvers<void>();
			const unsent = failedEmit({ resend: () => attempt.promise });
			const held = outcomeOf(buffered.hold(unsent));
			await elapse(early, 1_000);
			await elapse(early, holdMs - 1_001);

			attempt.reject(unsent.failure);

			expect(await settlesWithinATurn(held)).toBe(true);
		});
	});

	describe("when sending an emit again fails for no publish failure", () => {
		it("rejects that emit with it and goes on with the others", async () => {
			const broken = rejectionOf(
				buffer.hold(
					failedEmit({ resend: () => Promise.reject(new TypeError("broken")) }),
				),
			);
			const other = buffer.hold(
				failedEmit({ resend: () => Promise.resolve() }),
			);

			await elapse(clock, 1_000);

			expect({
				broken: await broken,
				other: await settlesWithinATurn(other),
			}).toEqual({ broken: new TypeError("broken"), other: true });
		});
	});

	describe("close", () => {
		it("waits for an emit that failed after it began", async () => {
			const first = buffer.hold(
				failedEmit({ resend: () => Promise.resolve() }),
			);
			const closing = buffer.close(new AbortController().signal);
			void buffer.hold(failedEmit());
			await elapse(clock, 1_000);

			await first;

			expect(await settlesWithinATurn(closing)).toBe(false);
		});

		it("waits for no first attempt that began after it did", async () => {
			const underway = Promise.withResolvers<void>();
			void buffer.track(underway.promise);
			const closing = buffer.close(new AbortController().signal);
			void buffer.track(neverReturns());

			underway.resolve();

			expect(await settlesWithinATurn(closing)).toBe(true);
		});

		it("gives up at its cutoff on what waits behind an unanswered emit", async () => {
			const cutoff = new AbortController();
			void buffer.hold(failedEmit());
			const behind = rejectionOf(buffer.hold(failedEmit()));
			void buffer.close(cutoff.signal);
			await elapse(clock, 1_000);

			cutoff.abort();

			expect(await behind).toEqual(
				anError(PublishRefusedError, { reason: "disconnected" }),
			);
		});

		it("holds nothing from then on", async () => {
			await buffer.close(new AbortController().signal);

			const refusal = await rejectionOf(
				buffer.hold(failedEmit({ resend: () => Promise.resolve() })),
			);

			expect(refusal).toEqual(
				anError(PublishRefusedError, { reason: "disconnected" }),
			);
		});

		describe("when the buffer is off", () => {
			it("waits for no first attempt", async () => {
				const off = new OutageBuffer({
					holdMs: 0,
					clock,
					random: new FakeRandom(),
				});
				void off.track(neverReturns());

				const closing = off.close(new AbortController().signal);

				expect(await settlesWithinATurn(closing)).toBe(true);
			});
		});
	});
});
