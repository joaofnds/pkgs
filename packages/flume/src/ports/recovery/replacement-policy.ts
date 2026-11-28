import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { optionBag } from "../../domain/option-bag";
import { observeFailure } from "../observe-failure";
import { observeSafely } from "../observe-safely";
import { FailureObservation } from "../probe";
import { RecoveryTime } from "./recovery-time";

export interface ReplacementLimits {
	readonly optionPath: string;
	readonly startsPerMinute: number;
	readonly concurrency: number;
	readonly owners: number;
}

export interface ReplacementBackoffContext {
	readonly owner: string;
	readonly attempt: number;
	readonly failure?: FailureObservation;
}

export type BackoffFallback = "invalid-delay" | "async-result" | "hook-threw";

export interface ManagedReplacementOptions {
	readonly initialMs?: number;
	readonly maximumMs?: number;
	readonly multiplier?: number;
	readonly jitterLowerFraction?: number;
	readonly attemptTimeoutMs?: number;
	readonly episodeTimeoutMs?: number;
	readonly startsPerMinute?: number;
	readonly concurrency?: number;
	readonly backoff?: (context: ReplacementBackoffContext) => number | undefined;
	readonly onBackoffFallback?: (reason: BackoffFallback) => void;
}

export const replacementWindowMs = 60_000;

export class ReplacementPolicy {
	readonly initialMs: number;
	readonly maximumMs: number;
	readonly multiplier: number;
	readonly jitterLowerFraction: number;
	readonly attemptTimeoutMs: number;
	readonly episodeTimeoutMs: number;
	readonly startsPerMinute: number;
	readonly concurrency: number;
	readonly queueLimit: number;
	private readonly backoff: ManagedReplacementOptions["backoff"];
	private readonly onFallback: ManagedReplacementOptions["onBackoffFallback"];
	private nextDiagnostic = -Infinity;

	constructor(
		limits: ReplacementLimits,
		input: ManagedReplacementOptions,
		private readonly time: RecoveryTime,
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
		const field = (name: keyof ManagedReplacementOptions) =>
			`${limits.optionPath}.${name}`;
		const bounded = (
			name: keyof ManagedReplacementOptions,
			fallback: number,
			min: number,
			max: number,
			unit: string,
			integer = true,
		) => {
			const raw = options[name];
			const value = raw === undefined ? fallback : raw;
			if (
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				(integer && !Number.isSafeInteger(value)) ||
				value < min ||
				value > max
			)
				throw new InvalidFlumeConfigurationError(
					field(name),
					(integer ? "an integer" : "a number") +
						" between " +
						min +
						" and " +
						max +
						" " +
						unit,
				);
			return value;
		};
		this.initialMs = bounded("initialMs", 1000, 2, 100_000, "ms");
		this.maximumMs = bounded(
			"maximumMs",
			100_000,
			this.initialMs,
			300_000,
			"ms",
		);
		this.multiplier = bounded(
			"multiplier",
			2,
			1,
			4,
			"times the previous interval",
			false,
		);
		this.jitterLowerFraction = bounded(
			"jitterLowerFraction",
			0.5,
			0.25,
			0.75,
			"of the nominal interval",
			false,
		);
		if (Math.ceil(this.initialMs * this.jitterLowerFraction) >= this.initialMs)
			throw new InvalidFlumeConfigurationError(
				field("initialMs"),
				"large enough for at least two distinct jitter samples in milliseconds",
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
		for (const name of ["backoff", "onBackoffFallback"] as const) {
			if (options[name] !== undefined && typeof options[name] !== "function")
				throw new InvalidFlumeConfigurationError(
					field(name),
					"a synchronous function",
				);
		}
		this.backoff = options.backoff as ManagedReplacementOptions["backoff"];
		this.onFallback =
			options.onBackoffFallback as ManagedReplacementOptions["onBackoffFallback"];
	}

	delay(owner: string, attempt: number, cause?: unknown): number {
		const builtIn = Math.floor(
			Math.min(
				this.maximumMs,
				this.initialMs * this.multiplier ** (attempt - 1),
			),
		);
		const nominal = this.override(owner, attempt, cause) ?? builtIn;
		const lower = Math.ceil(nominal * this.jitterLowerFraction);
		return lower + Math.floor(this.time.random() * (nominal - lower + 1));
	}

	private override(
		owner: string,
		attempt: number,
		cause: unknown,
	): number | undefined {
		if (!this.backoff) return;
		try {
			const result: unknown = this.backoff(
				Object.freeze({
					owner,
					attempt,
					failure: cause === undefined ? undefined : observeFailure(cause),
				}),
			);
			if (result === undefined) return;
			if (
				typeof result === "number" &&
				Number.isSafeInteger(result) &&
				result <= this.maximumMs &&
				Math.ceil(result * this.jitterLowerFraction) < result
			)
				return result;
			if (
				result !== null &&
				(typeof result === "object" || typeof result === "function") &&
				typeof (result as PromiseLike<unknown>).then === "function"
			) {
				void Promise.resolve(result).catch(() => {});
				this.report("async-result");
			} else {
				this.report("invalid-delay");
			}
		} catch {
			this.report("hook-threw");
		}
	}

	private report(reason: BackoffFallback): void {
		const now = this.time.now();
		if (now < this.nextDiagnostic) return;
		this.nextDiagnostic = now + replacementWindowMs;
		observeSafely(() => this.onFallback?.(reason));
	}
}
