import {
	type RetryDelayOptions,
	resolveRetryDelay,
} from "../domain/delivery-settings";
import { boundedSetting, optionBag } from "../domain/option-bag";

export interface ReplayOptions {
	readonly maxAttempts?: number;
	readonly episodeMs?: number;
	readonly activeSends?: number;
	readonly maxPending?: number;
	readonly maxBytes?: number;
	readonly maxRecords?: number;
	readonly receiptHorizonMs?: number;
	readonly attemptDeadlineMs?: number;
	readonly retryDelay?: RetryDelayOptions;
}

export function resolveReplayPolicy(input?: ReplayOptions) {
	const values = optionBag(input, "relay", [
		"maxAttempts",
		"episodeMs",
		"activeSends",
		"maxPending",
		"maxBytes",
		"maxRecords",
		"receiptHorizonMs",
		"attemptDeadlineMs",
		"retryDelay",
	]);
	const number = (
		key: keyof ReplayOptions,
		standard: number,
		low: number,
		high: number,
		unit: string,
	) => boundedSetting(values[key], `relay.${key}`, standard, low, high, unit);
	const { initialMs, maximumMs, multiplier, jitterLowerFraction } =
		resolveRetryDelay(values.retryDelay, "relay.retryDelay");
	return Object.freeze({
		maxAttempts: number("maxAttempts", 5, 1, 10, "reservations"),
		episodeMs: number("episodeMs", 300000, 1000, 600000, "ms"),
		activeSends: number("activeSends", 2, 1, 4, "sends"),
		maxPending: number("maxPending", 4096, 1, 4096, "intents"),
		maxBytes: number(
			"maxBytes",
			128 * 1024 * 1024,
			1,
			128 * 1024 * 1024,
			"bytes",
		),
		maxRecords: number(
			"maxRecords",
			8192,
			1,
			8192,
			"active intents and retained receipts",
		),
		receiptHorizonMs: number("receiptHorizonMs", 86400000, 1, 86400000, "ms"),
		attemptDeadlineMs: number("attemptDeadlineMs", 5000, 100, 10000, "ms"),
		retryDelay: Object.freeze({
			initialMs,
			maximumMs,
			multiplier,
			jitterLowerFraction,
		}),
	});
}
export type ReplayPolicy = ReturnType<typeof resolveReplayPolicy>;
