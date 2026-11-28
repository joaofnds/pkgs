import { describe, expect, it } from "bun:test";
import {
	InvalidFlumeConfigurationError,
	TopologyManifest,
} from "@joaofnds/flume";
import {
	InvalidIdleTimeError,
	InvalidRateError,
	InvalidSocketTimeoutError,
	InvalidTimeoutError,
	RedisStreamsBroker,
} from "./index";
import { InvalidCountError } from "./invalid-count-error";
import { InvalidIntervalError } from "./invalid-interval-error";
import {
	RedisStreamsBrokerOptions,
	resolveOptions,
	resolveReclaim,
} from "./options";
import { RedisRegistration } from "./redis-registration";

const manifest = new TopologyManifest({
	generation: "test",
	topics: [{ name: "orders", subscriptions: [] }],
});
const registration = new RedisRegistration(
	manifest,
	"options-test",
	resolveReclaim(),
).receipt;
const redis = { url: "redis://localhost:6381" };
const MAX_TIMER_MS = 2 ** 31 - 1;

const INTERVAL_OPTIONS = [
	{
		option: "reclaim.interval",
		maximum: Number.MAX_SAFE_INTEGER,
		withInterval: (interval: number): RedisStreamsBrokerOptions => ({
			manifest,
			registration,
			redis,
			reclaim: { interval },
		}),
	},
	{
		option: "healthCheckInterval",
		maximum: MAX_TIMER_MS,
		withInterval: (healthCheckInterval: number): RedisStreamsBrokerOptions => ({
			redis,
			manifest,
			registration,
			healthCheckInterval,
		}),
	},
];

const REJECTED_COUNTS = [0, -1, 1.5, 513];
const REJECTED_TIMEOUTS = [0, -1, 1.5, MAX_TIMER_MS - 4999];
const REJECTED_IDLE_TIMES = [-1, 1.5];
const REJECTED_RATES = [-1, Number.NaN, Number.POSITIVE_INFINITY];
const ACCEPTED_RATES = [0, 1.5];

const intervalCases = INTERVAL_OPTIONS.flatMap(
	({ option, maximum, withInterval }) =>
		[0, -1, 1.5, maximum + 1].map((value) => ({
			option,
			maximum,
			withInterval,
			value,
		})),
);

describe("resolveOptions", () => {
	it("gives each broker a distinct default identity within one process", () => {
		const resolved = resolveOptions({ manifest, registration, redis });

		expect(resolved.instanceId).toBeUndefined();
		expect(resolved.consumerName).not.toBe(
			resolveOptions({ manifest, registration, redis: {} }).consumerName,
		);
	});

	it("accepts the default intervals", () => {
		expect(() =>
			resolveOptions({ manifest, registration, redis }),
		).not.toThrow();
	});

	it("accepts the largest read batch in the benchmark matrix", () => {
		expect(
			resolveOptions({ manifest, registration, redis, readCount: 500 })
				.readCount,
		).toBe(500);
	});

	it.each(intervalCases)(
		"rejects $option of $value",
		({ option, maximum, withInterval, value }) => {
			const thrown = thrownBy(() => resolveOptions(withInterval(value)));

			expect(thrown).toBeInstanceOf(InvalidIntervalError);
			expect(thrown).toMatchObject({ option, value, maximum });
		},
	);

	it.each(REJECTED_COUNTS)("rejects readCount of %s", (value) => {
		const thrown = thrownBy(() =>
			resolveOptions({ manifest, registration, redis, readCount: value }),
		);

		expect(thrown).toBeInstanceOf(InvalidCountError);
		expect(thrown).toMatchObject({ option: "readCount", value });
	});

	it.each(REJECTED_TIMEOUTS)("rejects readTimeout of %s", (value) => {
		const thrown = thrownBy(() =>
			resolveOptions({ manifest, registration, redis, readTimeout: value }),
		);

		expect(thrown).toBeInstanceOf(InvalidTimeoutError);
		expect(thrown).toMatchObject({ option: "readTimeout", value });
	});

	it("accepts the smallest readTimeout that still blocks", () => {
		expect(() =>
			resolveOptions({ manifest, registration, redis, readTimeout: 1 }),
		).not.toThrow();
	});

	it("accepts a read timeout whose deadline reaches the timer limit", () => {
		const resolved = resolveOptions({
			manifest,
			registration,
			redis,
			readTimeout: MAX_TIMER_MS - 5000,
		});

		expect(resolved.readDeadline).toBe(MAX_TIMER_MS);
	});

	it.each(REJECTED_IDLE_TIMES)("rejects reclaim.minIdleTime of %s", (value) => {
		const thrown = thrownBy(() =>
			resolveOptions({
				manifest,
				registration,
				redis,
				reclaim: { minIdleTime: value },
			}),
		);

		expect(thrown).toBeInstanceOf(InvalidIdleTimeError);
		expect(thrown).toMatchObject({ option: "reclaim.minIdleTime", value });
	});

	it("accepts a reclaim.minIdleTime of zero, which claims anything pending", () => {
		expect(() =>
			resolveOptions({
				manifest,
				registration,
				redis,
				reclaim: { minIdleTime: 0 },
			}),
		).not.toThrow();
	});

	it.each(REJECTED_RATES)(
		"rejects reclaim.throughputThreshold of %s",
		(value) => {
			const thrown = thrownBy(() =>
				resolveOptions({
					manifest,
					registration,
					redis,
					reclaim: { throughputThreshold: value },
				}),
			);

			expect(thrown).toBeInstanceOf(InvalidRateError);
			expect(thrown).toMatchObject({
				option: "reclaim.throughputThreshold",
				value,
			});
		},
	);

	it.each(ACCEPTED_RATES)(
		"accepts a reclaim.throughputThreshold of %s",
		(value) => {
			expect(() =>
				resolveOptions({
					manifest,
					registration,
					redis,
					reclaim: { throughputThreshold: value },
				}),
			).not.toThrow();
		},
	);

	describe("with a socket timeout", () => {
		const readTimeout = 500;
		const withSocketTimeout = (
			socketTimeout: number,
		): RedisStreamsBrokerOptions => ({
			manifest,
			registration,
			redis: { ...redis, pingInterval: 60_000, socket: { socketTimeout } },
			readTimeout,
		});

		it.each([
			2 * readTimeout - 1,
			2 * readTimeout + 0.5,
			MAX_TIMER_MS + 1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		])("rejects a socketTimeout of %s", (value) => {
			const thrown = thrownBy(() => resolveOptions(withSocketTimeout(value)));

			expect(thrown).toBeInstanceOf(InvalidSocketTimeoutError);
			expect(thrown).toMatchObject({ socketTimeout: value, readTimeout });
		});

		it.each([
			[2 * readTimeout, readTimeout],
			[MAX_TIMER_MS, Math.floor(MAX_TIMER_MS / 2)],
		])(
			"pings every half of a socketTimeout of %s, replacing the caller's interval",
			(socketTimeout, pingInterval) => {
				expect(resolveOptions(withSocketTimeout(socketTimeout)).redis).toEqual({
					...redis,
					socket: { socketTimeout },
					pingInterval,
				});
			},
		);

		it("leaves a socketTimeout of zero, which arms no timeout, untouched", () => {
			expect(resolveOptions(withSocketTimeout(0)).redis).toEqual({
				...redis,
				socket: { socketTimeout: 0 },
				pingInterval: 60_000,
			});
		});

		it("keeps the caller's ping interval without a socket timeout", () => {
			expect(
				resolveOptions({
					manifest,
					registration,
					redis: { ...redis, pingInterval: 60_000 },
				}).redis,
			).toEqual({ ...redis, pingInterval: 60_000 });
		});
	});
});

function thrownBy(resolve: () => unknown): unknown {
	try {
		resolve();
	} catch (error) {
		return error;
	}
	return undefined;
}

describe("RedisStreamsBroker transport settings", () => {
	const connection = {
		manifest,
		registration,
		redis: { url: "redis://:hidden@localhost:6381" },
	};

	it("inherits untouched limits and exposes only immutable admission settings", () => {
		const broker = new RedisStreamsBroker({
			...connection,
			transport: { publish: { maxCount: 7 } },
		});
		const defaults = new RedisStreamsBroker(connection).transportSettings;
		expect(broker.transportSettings).toEqual({
			...defaults,
			publish: {
				...defaults.publish,
				maxCount: { value: 7, unit: "operations", source: "override" },
			},
		});
		expect(broker.publishWindow.limits.maxCount).toBe(7);
		expect(Object.isFrozen(broker.transportSettings.publish.maxCount)).toBe(
			true,
		);
		expect(JSON.stringify(broker.transportSettings)).not.toContain("hidden");
	});

	it("rejects malformed transport overrides during construction with the adapter field path", () => {
		let failure: unknown;
		try {
			new RedisStreamsBroker({
				...connection,
				transport: { settlement: { timeoutMs: null as unknown as number } },
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(InvalidFlumeConfigurationError);
		expect(failure).toMatchObject({
			field: "redis.transport.settlement.timeoutMs",
		});
	});
});
