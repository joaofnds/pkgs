import {
	DeliveryBackoffContext,
	RetryDelayOptions,
	resolveRetryDelay,
} from "../../domain/delivery-settings";
import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { boundedSetting, optionBag } from "../../domain/option-bag";
import { RecoveryTime } from "./recovery-time";
import { BackoffFallback, RetryDelayPolicy } from "./retry-delay-policy";

export type { BackoffFallback } from "./retry-delay-policy";

export interface ReplacementLimits {
	readonly optionPath: string;
	readonly startsPerMinute: number;
	readonly concurrency: number;
	readonly owners: number;
}

export type ReplacementBackoffContext = DeliveryBackoffContext;

export interface ManagedReplacementOptions extends RetryDelayOptions {
	readonly attemptTimeoutMs?: number;
	readonly episodeTimeoutMs?: number;
	readonly startsPerMinute?: number;
	readonly concurrency?: number;
	readonly backoff?: (context: ReplacementBackoffContext) => number | undefined;
	readonly onBackoffFallback?: (reason: BackoffFallback) => void;
}

export const replacementWindowMs = 60_000;

export class ReplacementPolicy {
	readonly attemptTimeoutMs: number;
	readonly episodeTimeoutMs: number;
	readonly startsPerMinute: number;
	readonly concurrency: number;
	readonly queueLimit: number;
	private readonly retryDelay: RetryDelayPolicy;

	constructor(
		limits: ReplacementLimits,
		input: ManagedReplacementOptions,
		time: RecoveryTime,
	) {
		for (const [name, limit] of Object.entries({
			startsPerMinute: limits.startsPerMinute,
			concurrency: limits.concurrency,
			owners: limits.owners,
		})) {
			if (!Number.isSafeInteger(limit) || limit < 1)
				throw new InvalidFlumeConfigurationError(
					`${limits.optionPath}.${name}`,
					"a positive integer capacity",
				);
		}
		const options = optionBag(input, limits.optionPath, [
			"initialMs",
			"maximumMs",
			"multiplier",
			"jitterLowerFraction",
			"attemptTimeoutMs",
			"episodeTimeoutMs",
			"startsPerMinute",
			"concurrency",
			"backoff",
			"onBackoffFallback",
		] satisfies (keyof ManagedReplacementOptions)[]);
		const bounded = (
			name: keyof ManagedReplacementOptions,
			fallback: number,
			min: number,
			max: number,
			unit: string,
		) =>
			boundedSetting(
				options[name],
				`${limits.optionPath}.${name}`,
				fallback,
				min,
				max,
				unit,
			);
		const {
			initialMs,
			maximumMs,
			multiplier,
			jitterLowerFraction,
			backoff,
			onBackoffFallback,
		} = options;
		const settings = resolveRetryDelay(
			{ initialMs, maximumMs, multiplier, jitterLowerFraction },
			limits.optionPath,
		);
		this.retryDelay = new RetryDelayPolicy(
			settings,
			{
				backoff: backoff as ManagedReplacementOptions["backoff"],
				onBackoffFallback:
					onBackoffFallback as ManagedReplacementOptions["onBackoffFallback"],
			},
			time,
			limits.optionPath,
		);
		this.attemptTimeoutMs = bounded(
			"attemptTimeoutMs",
			5000,
			250,
			10_000,
			"ms",
		);
		this.episodeTimeoutMs = bounded(
			"episodeTimeoutMs",
			60_000,
			1000,
			120_000,
			"ms",
		);
		const maxRate = limits.startsPerMinute;
		const maxConcurrency = limits.concurrency;
		this.startsPerMinute = bounded(
			"startsPerMinute",
			maxRate,
			1,
			maxRate,
			"starts per minute",
		);
		this.concurrency = bounded(
			"concurrency",
			maxConcurrency,
			1,
			maxConcurrency,
			"concurrent starts",
		);
		this.queueLimit = limits.owners;
	}

	delay(owner: string, attempt: number, cause?: unknown): number {
		return this.retryDelay.delay(owner, attempt, cause);
	}
}
