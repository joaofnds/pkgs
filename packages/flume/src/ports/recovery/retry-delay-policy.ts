import {
	DeliveryBackoff,
	RetryDelaySettings,
} from "../../domain/delivery-settings";
import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { Clock } from "../clock";
import { observeFailure } from "../observe-failure";
import { observeSafely } from "../observe-safely";
import { Random } from "../random";

export type BackoffFallback = "invalid-delay" | "async-result" | "hook-threw";

type FallbackListener = (reason: BackoffFallback) => void;

const FALLBACK_REPORT_INTERVAL_MS = 60_000;

export class RetryDelayPolicy {
	private nextDiagnostic = -Infinity;

	constructor(
		private readonly clock: Clock,
		private readonly random: Random,
		private readonly settings: RetryDelaySettings,
		private readonly backoff?: DeliveryBackoff,
	) {}

	delay(
		owner: string,
		attempt: number,
		cause?: unknown,
		onFallback?: FallbackListener,
	): number {
		if (!Number.isSafeInteger(attempt) || attempt < 1)
			throw new InvalidFlumeConfigurationError({
				field: "retry.attempt",
				requirement: "a positive safe integer",
			});
		const builtIn = Math.floor(
			Math.min(
				this.settings.maximumMs,
				this.settings.initialMs * this.settings.multiplier ** (attempt - 1),
			),
		);
		const nominal = this.override(owner, attempt, cause, onFallback) ?? builtIn;
		const lower = Math.ceil(nominal * this.settings.jitterLowerFraction);
		return lower + Math.floor(this.random.fraction() * (nominal - lower + 1));
	}

	private override(
		owner: string,
		attempt: number,
		cause: unknown,
		onFallback: FallbackListener | undefined,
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
		onFallback: FallbackListener | undefined,
	): void {
		const now = this.clock.monotonicNow();
		if (now < this.nextDiagnostic) return;
		this.nextDiagnostic = now + FALLBACK_REPORT_INTERVAL_MS;
		observeSafely(() => onFallback?.(reason));
	}
}
