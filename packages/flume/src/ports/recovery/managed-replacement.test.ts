import { describe, expect, test } from "bun:test";
import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { FakeRecoveryTime } from "../../test-support/fake-recovery-time";
import { ManagedReplacement, ReplacementActions } from "./managed-replacement";
import { ReplacementError } from "./replacement-error";
import { ManagedReplacementOptions } from "./replacement-policy";

const readerLimits = {
	optionPath: "readers",
	startsPerMinute: 10,
	concurrency: 2,
	owners: 16,
};
const connectionLimits = {
	optionPath: "connection",
	startsPerMinute: 5,
	concurrency: 1,
	owners: 1,
};
const untouched = new AbortController().signal;
const fast = { initialMs: 2, maximumMs: 2 };

function candidate(
	installed: string[],
	name: string,
): ReplacementActions<string> {
	return {
		start: async () => name,
		install: (value) => {
			installed.push(value);
		},
		discard: async () => {},
	};
}

function outcome(
	recovery: Promise<void>,
): Promise<ReplacementError | undefined> {
	return recovery.then(
		() => undefined,
		(error) => error,
	);
}

describe("ManagedReplacement", () => {
	test.each([
		[{ episodeTimoutMs: 1000 }, "connection.episodeTimoutMs"],
		[new Date(0), "connection"],
		[
			{
				get backoff() {
					throw new Error("private value");
				},
			},
			"connection.backoff",
		],
	] as const)(
		"rejects malformed options with an actionable field path",
		(options, field) => {
			expect(
				() =>
					new ManagedReplacement(
						connectionLimits,
						options as ManagedReplacementOptions,
					),
			).toThrow(
				expect.objectContaining({
					name: "InvalidFlumeConfigurationError",
					field,
				}),
			);
		},
	);

	test("begins the attempt budget only once the predecessor has retired", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			connectionLimits,
			{
				...fast,
				startsPerMinute: 1,
				attemptTimeoutMs: 250,
				episodeTimeoutMs: 1000,
			},
			time,
		);
		const retired = Promise.withResolvers<void>();
		const budgets: number[] = [];
		const installed: string[] = [];
		const recovery = gate.recover("broker", untouched, {
			...candidate(installed, "broker"),
			predecessor: retired.promise,
			start: async (_signal, budget) => {
				budgets.push(budget);
				return "broker";
			},
		});
		await time.advance(350);
		expect(budgets).toEqual([]);
		retired.resolve();
		await time.advance(1);
		await recovery;
		expect(budgets).toEqual([250]);
		expect(installed).toEqual(["broker"]);
		expect(time.pendingTimers).toBe(0);
	});

	test("ends a blocked episode without spending any start credit", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			connectionLimits,
			{
				...fast,
				startsPerMinute: 1,
				episodeTimeoutMs: 1000,
			},
			time,
		);
		const installed: string[] = [];
		const retired = Promise.withResolvers<void>();
		const blocked = outcome(
			gate.recover("broker", untouched, {
				...candidate(installed, "late"),
				predecessor: retired.promise,
			}),
		);
		await time.advance(1000);
		expect((await blocked)?.reason).toBe("episode-timeout");
		retired.resolve();
		const next = gate.recover(
			"broker",
			untouched,
			candidate(installed, "next"),
		);
		await time.advance(1);
		await next;
		expect(installed).toEqual(["next"]);
		expect(time.pendingTimers).toBe(0);
	});

	test("delays the first physical start by the resolved jitter", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(readerLimits, {}, time);
		const installed: string[] = [];
		const recovery = gate.recover("orders", new AbortController().signal, {
			start: async () => "orders",
			install: (candidate) => {
				installed.push(candidate);
			},
			discard: async () => {},
		});

		await time.advance(499);
		expect(installed).toEqual([]);
		await time.advance(1);
		await recovery;
		expect(installed).toEqual(["orders"]);
	});

	test("limits actual simultaneous starts and delays a third owner without spending its allowance", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(readerLimits, fast, time);
		const held = Promise.withResolvers<string>();
		const started: string[] = [];
		const installed: string[] = [];
		const owner = (name: string) =>
			gate.recover(name, untouched, {
				...candidate(installed, name),
				start: () => {
					started.push(name);
					return held.promise;
				},
			});
		const recoveries = [owner("a"), owner("b"), owner("c")];

		await time.advance(1);
		expect(started).toEqual(["a", "b"]);
		held.resolve("connected");
		await Promise.all(recoveries);
		expect(started).toEqual(["a", "b", "c"]);

		for (let i = 0; i < 4; i++) {
			const recovery = owner("c");
			await time.advance(1);
			await recovery;
		}
		expect((await outcome(owner("c")))?.reason).toBe("exhausted");
	});

	test("counts synchronous and rejected starts against a stable owner's rolling minute", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(readerLimits, fast, time);
		let starts = 0;
		const installed: string[] = [];
		const failure = new Error("refused");
		const failed = outcome(
			gate.recover("orders", untouched, {
				...candidate(installed, "orders"),
				start: () => {
					starts++;
					if (starts % 2) throw failure;
					return Promise.reject(failure);
				},
			}),
		);

		await time.advance(5);
		expect((await failed)?.cause).toBe(failure);
		expect(starts).toBe(5);
		expect(
			(
				await outcome(
					gate.recover("orders", untouched, candidate(installed, "orders")),
				)
			)?.reason,
		).toBe("exhausted");

		const sibling = gate.recover(
			"invoices",
			untouched,
			candidate(installed, "invoices"),
		);
		await time.advance(1);
		await sibling;
		await time.advance(59_995);
		const resumed = gate.recover(
			"orders",
			untouched,
			candidate(installed, "orders"),
		);
		await time.advance(1);
		await resumed;
		expect(installed).toEqual(["invoices", "orders"]);
	});

	test("shares the start rate even after all concurrent slots are free", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			readerLimits,
			{ ...fast, startsPerMinute: 1, episodeTimeoutMs: 120_000 },
			time,
		);
		const installed: string[] = [];
		const first = gate.recover(
			"orders",
			untouched,
			candidate(installed, "orders"),
		);
		const second = gate.recover(
			"invoices",
			untouched,
			candidate(installed, "invoices"),
		);

		await time.advance(60_000);
		await first;
		expect(installed).toEqual(["orders"]);
		await time.advance(1);
		await second;
		expect(installed).toEqual(["orders", "invoices"]);
	});

	test("stops a caller while the late start and its physical teardown retain the slot", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			readerLimits,
			{ ...fast, concurrency: 1 },
			time,
		);
		const stop = new AbortController();
		const late = Promise.withResolvers<string>();
		const teardown = Promise.withResolvers<void>();
		const installed: string[] = [];
		const discarded: string[] = [];
		let attempt: AbortSignal | undefined;
		const recovery = outcome(
			gate.recover("a", stop.signal, {
				...candidate(installed, "a"),
				start: (signal) => {
					attempt = signal;
					return late.promise;
				},
				discard: (value) => {
					discarded.push(value);
					return teardown.promise;
				},
			}),
		);
		const sibling = gate.recover("b", untouched, candidate(installed, "b"));

		await time.advance(1);
		stop.abort();
		expect((await recovery)?.reason).toBe("stopped");
		expect(attempt?.aborted).toBe(true);
		expect(
			(await outcome(gate.recover("a", untouched, candidate(installed, "a"))))
				?.reason,
		).toBe("already-recovering");
		late.resolve("late");
		await time.advance(100);
		expect(discarded).toEqual(["late"]);
		expect(installed).toEqual([]);

		teardown.resolve();
		await sibling;
		expect(installed).toEqual(["b"]);
		expect(time.pendingTimers).toBe(0);
	});

	test("expires an episode even when the driver ignores attempt cancellation", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			readerLimits,
			{ ...fast, episodeTimeoutMs: 1000, attemptTimeoutMs: 250 },
			time,
		);
		const late = Promise.withResolvers<string>();
		const installed: string[] = [];
		const starts: { signal: AbortSignal; remaining: number }[] = [];
		const recovery = outcome(
			gate.recover("orders", untouched, {
				...candidate(installed, "orders"),
				start: (signal, remaining) => {
					starts.push({ signal, remaining });
					return late.promise;
				},
			}),
		);

		await time.advance(251);
		expect(
			starts.map((start) => [start.signal.aborted, start.remaining]),
		).toEqual([[true, 250]]);
		await time.advance(749);
		expect((await recovery)?.reason).toBe("episode-timeout");

		late.resolve("late");
		await time.advance(1);
		expect(installed).toEqual([]);
		expect(starts.length).toBe(1);
		expect(time.pendingTimers).toBe(0);
	});

	test("includes queued time in the final dial budget", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			readerLimits,
			{ ...fast, concurrency: 1, episodeTimeoutMs: 1000 },
			time,
		);
		const held = Promise.withResolvers<string>();
		const installed: string[] = [];
		const remaining: number[] = [];
		const first = gate.recover("a", untouched, {
			...candidate(installed, "a"),
			start: () => held.promise,
		});
		const second = gate.recover("b", untouched, {
			...candidate(installed, "b"),
			start: async (_signal, ms) => {
				remaining.push(ms);
				return "b";
			},
		});

		await time.advance(950.5);
		held.resolve("a");
		await Promise.all([first, second]);

		expect(remaining).toEqual([49]);
	});

	test("bounds waiting owners and frees a cancelled queue entry before it starts", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(readerLimits, {}, time);
		const stop = new AbortController();
		const installed: string[] = [];
		const queued = Array.from({ length: 16 }, (_, index) =>
			outcome(
				gate.recover(
					String(index),
					stop.signal,
					candidate(installed, String(index)),
				),
			),
		);

		expect(
			(await outcome(gate.recover("0", untouched, candidate(installed, "0"))))
				?.reason,
		).toBe("already-recovering");
		expect(
			(
				await outcome(
					gate.recover("overflow", untouched, candidate(installed, "overflow")),
				)
			)?.reason,
		).toBe("queue-full");
		stop.abort();
		expect(
			new Set((await Promise.all(queued)).map((error) => error?.reason)),
		).toEqual(new Set(["stopped"]));
		expect(time.pendingTimers).toBe(0);

		const next = gate.recover("next", untouched, candidate(installed, "next"));
		await time.advance(500);
		await next;
		expect(installed).toEqual(["next"]);
	});

	test("counts one connection owner across successive recovery episodes", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(connectionLimits, fast, time);
		const installed: string[] = [];
		for (let index = 0; index < 5; index++) {
			const name = `sub${index}`;
			const recovery = gate.recover(
				"connection",
				untouched,
				candidate(installed, name),
			);
			expect(
				(
					await outcome(
						gate.recover(
							"connection",
							untouched,
							candidate(installed, "sibling"),
						),
					)
				)?.reason,
			).toBe("already-recovering");
			await time.advance(1);
			await recovery;
		}

		expect(
			(
				await outcome(
					gate.recover(
						"connection",
						untouched,
						candidate(installed, "another"),
					),
				)
			)?.reason,
		).toBe("exhausted");
	});

	test("retains jitter at the cap and honors a synchronous hook's nominal interval", async () => {
		const time = new FakeRecoveryTime();
		const attempts: { num: number; at: number }[] = [];
		const gate = new ManagedReplacement(
			readerLimits,
			{
				initialMs: 8,
				maximumMs: 8,
				backoff: (context) => {
					expect(Object.isFrozen(context)).toBe(true);
					expect(Object.isFrozen(context.failure)).toBe(true);
					return context.attempt === 1 ? 6 : undefined;
				},
			},
			time,
		);
		const installed: string[] = [];
		const recovery = gate.recover(
			"orders",
			untouched,
			{
				...candidate(installed, "orders"),
				start: async () => {
					const num = attempts.length + 1;
					attempts.push({ num, at: time.now() });
					if (num === 2) time.sample = 0.99999;
					if (num < 3) throw new Error();
					return "orders";
				},
			},
			new Error(),
		);

		await time.advance(15);
		await recovery;
		expect(attempts).toEqual([
			{ num: 1, at: 3 },
			{ num: 2, at: 7 },
			{ num: 3, at: 15 },
		]);
	});

	test.each([
		[
			"hook-threw",
			(): unknown => {
				throw new Error();
			},
		],
		["async-result", (): unknown => Promise.reject(new Error())],
		["invalid-delay", (): unknown => Infinity],
		["invalid-delay", (): unknown => 1],
		["invalid-delay", (): unknown => -2],
		["invalid-delay", (): unknown => 5.5],
		["invalid-delay", (): unknown => 11],
	] as const)(
		"falls back for %s and rate limits diagnostics across owners",
		async (reason, invalid) => {
			const time = new FakeRecoveryTime();
			const diagnostics: string[] = [];
			const starts: number[] = [];
			const gate = new ManagedReplacement(
				readerLimits,
				{
					initialMs: 6,
					maximumMs: 10,
					backoff: ((context) =>
						context.attempt === 1
							? invalid()
							: 4) as ManagedReplacementOptions["backoff"],
					onBackoffFallback: (event) => {
						diagnostics.push(event);
						throw new Error();
					},
				},
				time,
			);
			const installed: string[] = [];
			const recover = (name: string) => {
				let count = 0;
				return gate.recover(name, untouched, {
					...candidate(installed, name),
					start: async () => {
						starts.push(time.now());
						if (++count === 1) throw new Error();
						return name;
					},
				});
			};
			const recoveries = [recover("orders"), recover("invoices")];

			await time.advance(5);
			await Promise.all(recoveries);
			expect(starts).toEqual([3, 3, 5, 5]);
			expect(diagnostics).toEqual([reason]);
		},
	);

	test.each([
		[readerLimits, { initialMs: 1 }],
		[readerLimits, { initialMs: 2, jitterLowerFraction: 0.75 }],
		[readerLimits, { maximumMs: 999 }],
		[readerLimits, { maximumMs: 300_001 }],
		[readerLimits, { multiplier: Infinity }],
		[readerLimits, { jitterLowerFraction: 0.751 }],
		[readerLimits, { attemptTimeoutMs: 249 }],
		[readerLimits, { episodeTimeoutMs: 120_000.1 }],
		[readerLimits, { startsPerMinute: 11 }],
		[readerLimits, { concurrency: 3 }],
		[connectionLimits, { concurrency: 2 }],
		[connectionLimits, { startsPerMinute: 6 }],
		[connectionLimits, { startsPerMinute: NaN }],
		[readerLimits, { backoff: 4 }],
	] as const)(
		"refuses out-of-range %s overrides %o at construction",
		(backend, options) => {
			expect(
				() =>
					new ManagedReplacement(backend, options as ManagedReplacementOptions),
			).toThrow(InvalidFlumeConfigurationError);
		},
	);

	test("uses the inherited five-second attempt and sixty-second episode after a curve override", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(readerLimits, fast, time);
		const installed: string[] = [];
		const starts: number[] = [];
		const blocked = Promise.withResolvers<string>();
		const recovery = outcome(
			gate.recover("orders", untouched, {
				...candidate(installed, "orders"),
				start: (_signal, remaining) => {
					starts.push(remaining);
					return blocked.promise;
				},
			}),
		);

		await time.advance(60_000);
		expect((await recovery)?.reason).toBe("episode-timeout");
		expect(starts).toEqual([5000]);
		blocked.resolve("late");
		await time.advance(0);
		expect(installed).toEqual([]);
	});

	test("retries a cooperative attempt timeout once its driver has retired", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			readerLimits,
			{ ...fast, attemptTimeoutMs: 250 },
			time,
		);
		const starts: number[] = [];
		const installed: string[] = [];
		const recovery = gate.recover("orders", untouched, {
			...candidate(installed, "orders"),
			start: (signal) => {
				starts.push(time.now());
				if (starts.length === 1)
					return new Promise<string>((_, reject) =>
						signal.addEventListener("abort", () => reject(signal.reason), {
							once: true,
						}),
					);
				return Promise.resolve("recovered");
			},
		});

		await time.advance(252);
		await recovery;
		expect(starts).toEqual([1, 252]);
		expect(installed).toEqual(["recovered"]);
	});

	test("keeps a physical permit charged when late teardown fails", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(
			readerLimits,
			{ ...fast, concurrency: 1, episodeTimeoutMs: 1000 },
			time,
		);
		const installed: string[] = [];
		const discardError = new Error("close incomplete");
		const first = outcome(
			gate.recover("a", untouched, {
				...candidate(installed, "a"),
				install: () => {
					throw new Error("bind failed");
				},
				discard: async () => {
					throw discardError;
				},
			}),
		);
		const second = outcome(
			gate.recover("b", untouched, candidate(installed, "b")),
		);

		await time.advance(1000);
		const failure = await first;
		expect(failure?.reason).toBe("retirement-failed");
		expect(failure?.cause).toBe(discardError);
		expect((await second)?.reason).toBe("episode-timeout");
		expect(installed).toEqual([]);
	});

	test("transfers ownership before a subsequent stop can revoke the completed installation", async () => {
		const time = new FakeRecoveryTime();
		const gate = new ManagedReplacement(readerLimits, fast, time);
		const stop = new AbortController();
		const installed: string[] = [];
		const result = outcome(
			gate.recover("orders", stop.signal, {
				...candidate(installed, "orders"),
				install: (name) => {
					installed.push(name);
					queueMicrotask(() => stop.abort());
				},
			}),
		);
		await time.advance(1);

		expect(await result).toBeUndefined();
		expect(installed).toEqual(["orders"]);
	});
});
