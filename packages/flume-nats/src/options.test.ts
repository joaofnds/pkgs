import { describe, expect, it } from "bun:test";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { InvalidConcurrencyError } from "./invalid-concurrency-error";
import { NatsStreamsBroker } from "./nats-streams-broker";
import { NatsBrokerOptions, resolveOptions } from "./options";

const NATS: NatsBrokerOptions["nats"] = { servers: "localhost:4223" };

describe(resolveOptions, () => {
	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
		"rejects concurrency %j with a named error carrying the value",
		(concurrency) => {
			expect(() => resolveOptions({ nats: NATS, concurrency })).toThrow(
				new InvalidConcurrencyError(concurrency),
			);
		},
	);

	it("accepts a concurrency of 1", () => {
		expect(resolveOptions({ nats: NATS, concurrency: 1 }).concurrency).toBe(1);
	});

	it("defaults concurrency to 10", () => {
		expect(resolveOptions({ nats: NATS }).concurrency).toBe(10);
	});

	it("gives independent brokers distinct default instance IDs", () => {
		expect(resolveOptions({ nats: NATS }).instanceId).not.toBe(
			resolveOptions({ nats: NATS }).instanceId,
		);
	});

	it("defaults the idle heartbeat to 15 seconds", () => {
		expect(resolveOptions({ nats: NATS }).idleHeartbeat).toBe(15_000);
	});

	it.each([0, 10.25, Number.NaN, Number.POSITIVE_INFINITY, 9_007_199_255])(
		"rejects acknowledgement wait %j before conversion to nanoseconds",
		(ackWait) => {
			expect(() => new NatsStreamsBroker({ nats: NATS, ackWait })).toThrow(
				InvalidFlumeConfigurationError,
			);
		},
	);

	it.each([500, 501, 30_000])(
		"accepts an idle heartbeat of %i ms",
		(idleHeartbeat) => {
			expect(resolveOptions({ nats: NATS, idleHeartbeat }).idleHeartbeat).toBe(
				idleHeartbeat,
			);
		},
	);

	it.each([0, 499, 500.5, 30_001, Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects an idle heartbeat of %j at broker construction",
		(idleHeartbeat) => {
			expect(
				() => new NatsStreamsBroker({ nats: NATS, idleHeartbeat }),
			).toThrow(InvalidFlumeConfigurationError);
		},
	);

	it("refuses an unbounded first dial even with a finite reconnect budget", () => {
		expect(() =>
			resolveOptions({
				nats: { ...NATS, waitOnFirstConnect: true, maxReconnectAttempts: 1 },
			}),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("reconnects without limit by default", () => {
		expect(resolveOptions({ nats: NATS }).nats.maxReconnectAttempts).toBe(-1);
	});

	it("keeps a reconnect budget the caller sets", () => {
		const nats = { ...NATS, maxReconnectAttempts: 3 };

		expect(resolveOptions({ nats }).nats.maxReconnectAttempts).toBe(3);
	});

	// the client reads an explicit undefined as 0 and gives up after one attempt
	it("reconnects without limit when the caller passes an unset budget", () => {
		const nats = { ...NATS, maxReconnectAttempts: undefined };

		expect(resolveOptions({ nats }).nats.maxReconnectAttempts).toBe(-1);
	});

	it("turns off async traces unless the caller turns them on", () => {
		expect(resolveOptions({ nats: NATS }).nats.noAsyncTraces).toBe(true);
		expect(
			resolveOptions({ nats: { ...NATS, noAsyncTraces: false } }).nats
				.noAsyncTraces,
		).toBe(false);
	});

	it("passes the caller's connection options through", () => {
		expect(resolveOptions({ nats: NATS }).nats.servers).toBe(NATS.servers);
	});

	it("rejects an invalid concurrency at broker construction", () => {
		expect(() => new NatsStreamsBroker({ nats: NATS, concurrency: 0 })).toThrow(
			new InvalidConcurrencyError(0),
		);
	});

	it("no longer accepts readCount", () => {
		// @ts-expect-error readCount was replaced by concurrency
		const options: NatsBrokerOptions = { nats: NATS, readCount: 10 };
		expect(options).toBeDefined();
	});
});
