import { describe, expect, it } from "bun:test";
import {
	consumeOptionsFor,
	EXPIRES_MS,
	IDLE_HEARTBEAT_MS,
} from "./consume-options";

describe(consumeOptionsFor, () => {
	it.each([
		{ idleHeartbeat: 500, expires: 1000 },
		{ idleHeartbeat: 15_000, expires: 30_000 },
		{ idleHeartbeat: 30_000, expires: 60_000 },
	])(
		"expires pulls after two $idleHeartbeat ms heartbeats",
		({ idleHeartbeat, expires }) => {
			expect(consumeOptionsFor({ concurrency: 10, idleHeartbeat })).toEqual({
				max_messages: 10,
				threshold_messages: 8,
				idle_heartbeat: idleHeartbeat,
				expires,
			});
		},
	);

	it.each([
		{ concurrency: 1, maxMessages: 2, thresholdMessages: 1 },
		{ concurrency: 2, maxMessages: 2, thresholdMessages: 1 },
		{ concurrency: 3, maxMessages: 3, thresholdMessages: 2 },
		{ concurrency: 4, maxMessages: 4, thresholdMessages: 3 },
		{ concurrency: 10, maxMessages: 10, thresholdMessages: 8 },
		{ concurrency: 64, maxMessages: 64, thresholdMessages: 48 },
	])(
		"derives max_messages $maxMessages and threshold_messages $thresholdMessages for concurrency $concurrency",
		({ concurrency, maxMessages, thresholdMessages }) => {
			const options = consumeOptionsFor({
				concurrency,
				idleHeartbeat: IDLE_HEARTBEAT_MS,
			});

			expect(options).toMatchObject({
				max_messages: maxMessages,
				threshold_messages: thresholdMessages,
				expires: EXPIRES_MS,
				idle_heartbeat: IDLE_HEARTBEAT_MS,
			});
		},
	);

	it.each(
		Array.from({ length: 64 }, (_, i) => i + 1).concat(Number.MAX_SAFE_INTEGER),
	)(
		"keeps the progress invariant for every concurrency, e.g. %i",
		(concurrency) => {
			const options = consumeOptionsFor({
				concurrency,
				idleHeartbeat: IDLE_HEARTBEAT_MS,
			});

			expect(options.max_messages).toBeGreaterThanOrEqual(2);
			expect(options.threshold_messages).toBeGreaterThanOrEqual(1);
			expect(options.threshold_messages).toBeLessThan(
				options.max_messages as number,
			);
			expect(options.expires).toBe(EXPIRES_MS);
			expect(options.idle_heartbeat).toBe(IDLE_HEARTBEAT_MS);
		},
	);

	it("returns a fresh object on every call", () => {
		expect(
			consumeOptionsFor({ concurrency: 10, idleHeartbeat: IDLE_HEARTBEAT_MS }),
		).not.toBe(
			consumeOptionsFor({ concurrency: 10, idleHeartbeat: IDLE_HEARTBEAT_MS }),
		);
	});
});
