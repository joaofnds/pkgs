import { RecoveryTime, systemRecoveryTime } from "./recovery-time";
import { ReplacementError } from "./replacement-error";
import {
	ManagedReplacementOptions,
	ReplacementLimits,
	ReplacementPolicy,
	replacementWindowMs,
} from "./replacement-policy";

export interface ReplacementActions<T> {
	/** Existing work must retire within the episode, before charging a physical start. */
	readonly predecessor?: Promise<void>;
	/** Reject only after releasing all physical work, including failed dials. */
	start(signal: AbortSignal, remainingMs: number): Promise<T>;
	/** Take ownership synchronously after start completes. */
	install(candidate: T): void;
	/** Resolve only when an uninstalled candidate has physically retired. */
	discard(candidate: T): Promise<void>;
	retryable?(cause: unknown): boolean;
}

const ownerStartsPerMinute = 5;

export class ManagedReplacement {
	private readonly policy: ReplacementPolicy;
	private readonly episodes = new Set<string>();
	private readonly active = new Set<string>();
	private readonly starts: { owner: string; at: number }[] = [];
	private readonly waiters = new Set<() => void>();

	constructor(
		limits: ReplacementLimits,
		options: ManagedReplacementOptions = {},
		private readonly time: RecoveryTime = systemRecoveryTime,
	) {
		this.policy = new ReplacementPolicy(limits, options, time);
	}

	async recover<T>(
		owner: string,
		signal: AbortSignal,
		actions: ReplacementActions<T>,
		cause?: unknown,
	): Promise<void> {
		if (signal.aborted) throw new ReplacementError("stopped");
		if (this.episodes.has(owner) || this.active.has(owner))
			throw new ReplacementError("already-recovering");
		if (this.episodes.size >= this.policy.queueLimit)
			throw new ReplacementError("queue-full");
		this.episodes.add(owner);
		const deadline = this.time.now() + this.policy.episodeTimeoutMs;
		try {
			if (actions.predecessor)
				await this.waitForPredecessor(actions.predecessor, signal, deadline);
			while (true) {
				const count = this.ownerStarts(owner);
				if (count >= ownerStartsPerMinute)
					throw new ReplacementError("exhausted", { cause });
				const readyAt =
					this.time.now() + this.policy.delay(owner, count + 1, cause);
				try {
					await this.startWhenAdmitted(
						owner,
						signal,
						readyAt,
						deadline,
						actions,
					);
					return;
				} catch (error) {
					this.checkDeadline(signal, deadline);
					if (
						error instanceof ReplacementError &&
						error.reason !== "attempt-timeout"
					)
						throw error;
					if (actions.retryable && !actions.retryable(error)) throw error;
					cause = error;
				}
			}
		} finally {
			this.episodes.delete(owner);
		}
	}

	private async waitForPredecessor(
		predecessor: Promise<void>,
		signal: AbortSignal,
		deadline: number,
	): Promise<void> {
		const elapsed = Promise.withResolvers<void>();
		const wake = () => elapsed.resolve();
		const cancel = this.time.after(deadline - this.time.now(), wake);
		signal.addEventListener("abort", wake, { once: true });
		try {
			await Promise.race([predecessor, elapsed.promise]);
		} catch (cause) {
			throw new ReplacementError("retirement-failed", { cause });
		} finally {
			cancel();
			signal.removeEventListener("abort", wake);
		}
		this.checkDeadline(signal, deadline);
	}

	private ownerStarts(owner: string): number {
		this.prune();
		return this.starts.filter((start) => start.owner === owner).length;
	}

	private prune(): void {
		const cutoff = this.time.now() - replacementWindowMs;
		while (this.starts.length && this.starts[0].at <= cutoff)
			this.starts.shift();
	}

	private checkDeadline(signal: AbortSignal, deadline: number): void {
		if (signal.aborted) throw new ReplacementError("stopped");
		if (this.time.now() >= deadline)
			throw new ReplacementError("episode-timeout");
	}

	private async startWhenAdmitted<T>(
		owner: string,
		signal: AbortSignal,
		readyAt: number,
		deadline: number,
		actions: ReplacementActions<T>,
	): Promise<void> {
		while (true) {
			this.checkDeadline(signal, deadline);
			const now = this.time.now();
			if (now < readyAt || deadline - now < 1) {
				await this.wait(
					deadline - now < 1 ? deadline : Math.min(readyAt, deadline),
					signal,
					false,
				);
				continue;
			}
			this.prune();
			if (this.starts.length >= this.policy.startsPerMinute) {
				await this.wait(
					Math.min(this.starts[0].at + replacementWindowMs, deadline),
					signal,
					false,
				);
				continue;
			}
			if (
				this.active.has(owner) ||
				this.active.size >= this.policy.concurrency
			) {
				await this.wait(deadline, signal, true);
				continue;
			}
			this.starts.push({ owner, at: now });
			this.active.add(owner);
			return this.attempt(owner, signal, now, deadline, actions);
		}
	}

	private wait(
		until: number,
		signal: AbortSignal,
		capacity: boolean,
	): Promise<void> {
		return new Promise((resolve) => {
			const wake = () => {
				cancel();
				this.waiters.delete(wake);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			const cancel = this.time.after(until - this.time.now(), wake);
			if (capacity) this.waiters.add(wake);
			signal.addEventListener("abort", wake, { once: true });
		});
	}

	private release(owner: string): void {
		this.active.delete(owner);
		for (const wake of this.waiters) wake();
	}

	private attempt<T>(
		owner: string,
		signal: AbortSignal,
		now: number,
		episodeEnd: number,
		actions: ReplacementActions<T>,
	): Promise<void> {
		const controller = new AbortController();
		const result = Promise.withResolvers<void>();
		const end = Math.min(episodeEnd, now + this.policy.attemptTimeoutMs);
		const cancel = () => {
			detach();
			const reason = new ReplacementError(
				signal.aborted
					? "stopped"
					: end === episodeEnd
						? "episode-timeout"
						: "attempt-timeout",
			);
			controller.abort(reason);
			result.reject(reason);
		};
		const cancelTimer = this.time.after(end - now, cancel);
		signal.addEventListener("abort", cancel, { once: true });
		const detach = () => {
			cancelTimer();
			signal.removeEventListener("abort", cancel);
		};
		const checkAttempt = () => {
			if (signal.aborted || this.time.now() >= end) cancel();
			controller.signal.throwIfAborted();
		};

		const prepare = async () => {
			const candidate = await actions.start(
				controller.signal,
				Math.floor(end - now),
			);
			try {
				checkAttempt();
				actions.install(candidate);
			} catch (error) {
				try {
					await actions.discard(candidate);
				} catch (cause) {
					throw new ReplacementError("retirement-failed", { cause });
				}
				throw error;
			}
			detach();
			this.release(owner);
			result.resolve();
		};

		void prepare().catch((error) => {
			detach();
			if (!(
				error instanceof ReplacementError &&
				error.reason === "retirement-failed"
			))
				this.release(owner);
			if (signal.aborted || this.time.now() >= end) cancel();
			result.reject(error);
		});
		return result.promise;
	}
}
