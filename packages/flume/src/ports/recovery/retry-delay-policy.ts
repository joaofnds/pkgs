import {
	DeliveryBackoff,
	RetryDelayOptions,
	RetryDelaySettings,
	resolveRetryDelay,
} from "../../domain/delivery-settings";
import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { optionBag } from "../../domain/option-bag";
import { observeFailure } from "../observe-failure";
import { observeSafely } from "../observe-safely";
import { RecoveryTime, systemRecoveryTime } from "./recovery-time";

export type RetryDelayTime = Pick<RecoveryTime, "now" | "random">;

export type BackoffFallback = "invalid-delay" | "async-result" | "hook-threw";

interface BackoffHooks {
	readonly backoff?: DeliveryBackoff;
	readonly onBackoffFallback?: (reason: BackoffFallback) => void;
}

export class RetryDelayPolicy {
	private readonly settings: RetryDelaySettings;
	private readonly backoff?: DeliveryBackoff;
	private readonly onFallback?: BackoffHooks["onBackoffFallback"];
	private nextDiagnostic = -Infinity;

	constructor(
		settings: RetryDelayOptions = {},
		hooks: BackoffHooks = {},
		private readonly time: RetryDelayTime = systemRecoveryTime,
		path = "subscription.retryDelay",
	) {
		this.settings = resolveRetryDelay(settings, path);
		const options = optionBag(hooks, path, ["backoff", "onBackoffFallback"]);
		for (const name of ["backoff", "onBackoffFallback"] as const) {
			if (options[name] !== undefined && typeof options[name] !== "function")
				throw new InvalidFlumeConfigurationError(
					`${path}.${name}`,
					"a synchronous function",
				);
		}
		this.backoff = options.backoff as BackoffHooks["backoff"];
		this.onFallback =
			options.onBackoffFallback as BackoffHooks["onBackoffFallback"];
	}
	delay(
		owner: string,
		attempt: number,
		cause?: unknown,
		onFallback = this.onFallback,
	): number {
		if (!Number.isSafeInteger(attempt) || attempt < 1)
			throw new InvalidFlumeConfigurationError(
				"retry.attempt",
				"a positive safe integer",
			);
		const builtIn = Math.floor(
			Math.min(
				this.settings.maximumMs,
				this.settings.initialMs * this.settings.multiplier ** (attempt - 1),
			),
		);
		const nominal = this.override(owner, attempt, cause, onFallback) ?? builtIn;
		const lower = Math.ceil(nominal * this.settings.jitterLowerFraction);
		return lower + Math.floor(this.time.random() * (nominal - lower + 1));
	}

	private override(
		owner: string,
		attempt: number,
		cause: unknown,
		onFallback: BackoffHooks["onBackoffFallback"],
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
				result <= this.settings.maximumMs &&
				Math.ceil(result * this.settings.jitterLowerFraction) < result
			)
				return result;
			if (
				result !== null &&
				(typeof result === "object" || typeof result === "function") &&
				typeof (result as PromiseLike<unknown>).then === "function"
			) {
				void Promise.resolve(result).catch(() => {});
				this.report("async-result", onFallback);
			} else {
				this.report("invalid-delay", onFallback);
			}
		} catch {
			this.report("hook-threw", onFallback);
		}
	}

	private report(
		reason: BackoffFallback,
		onFallback: BackoffHooks["onBackoffFallback"],
	): void {
		const now = this.time.now();
		if (now < this.nextDiagnostic) return;
		this.nextDiagnostic = now + 60_000;
		observeSafely(() => onFallback?.(reason));
	}
}
