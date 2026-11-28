import { observeSafely } from "./observe-safely";

export type ConsumerFailureReason =
	"exhausted" | "refused" | "missing-topology" | "failed";

export interface ConsumerFailure {
	readonly status: "terminal";
	readonly reason: ConsumerFailureReason;
	readonly scope: "connection" | "subscription";
	readonly cause?: unknown;
	readonly recoveryCause?: unknown;
}

export type ConsumerOutcome = { readonly status: "stopped" } | ConsumerFailure;

export type ConsumerState =
	| {
			readonly status:
				"registered" | "starting" | "running" | "stalled" | "draining";
	  }
	| ConsumerOutcome;

export interface ConsumerObservation {
	readonly state: ConsumerState;
	readonly terminal: Promise<ConsumerOutcome>;
	observeTerminal(listener: (outcome: ConsumerOutcome) => void): () => void;
}

export class ConsumerLifetime implements ConsumerObservation {
	private current: ConsumerState;
	private readonly completion = Promise.withResolvers<ConsumerOutcome>();
	private readonly listeners = new Set<(outcome: ConsumerOutcome) => void>();
	readonly terminal = this.completion.promise;
	readonly observation: ConsumerObservation;

	constructor(initial: "registered" | "starting" | "running" = "running") {
		this.current = Object.freeze({ status: initial });
		const owner = this;
		this.observation = Object.freeze({
			get state() {
				return owner.state;
			},
			terminal: this.terminal,
			observeTerminal: this.observeTerminal.bind(this),
		});
	}

	get state(): ConsumerState {
		return this.current;
	}

	observeTerminal(listener: (outcome: ConsumerOutcome) => void): () => void {
		const state = this.current;
		if (state.status === "stopped" || state.status === "terminal") {
			observeSafely(() => listener(state));
		} else {
			this.listeners.add(listener);
		}
		return () => this.listeners.delete(listener);
	}

	stall(): void {
		if (this.current.status === "running")
			this.current = Object.freeze({ status: "stalled" });
	}

	resume(): void {
		if (this.current.status === "stalled" || this.current.status === "starting")
			this.current = Object.freeze({ status: "running" });
	}

	drain(): void {
		if (this.current.status !== "terminal" && this.current.status !== "stopped")
			this.current = Object.freeze({ status: "draining" });
	}

	stop(): void {
		this.finish({ status: "stopped" });
	}

	fail(
		reason: ConsumerFailureReason,
		cause?: unknown,
		scope: ConsumerFailure["scope"] = "subscription",
		...recovery: [cause?: unknown]
	): void {
		this.finish({
			status: "terminal",
			reason,
			scope,
			cause,
			...(recovery.length && { recoveryCause: recovery[0] }),
		});
	}

	static failConnection(
		owners: Iterable<ConsumerLifetime>,
		reason: ConsumerFailureReason,
		cause?: unknown,
		...recovery: [cause?: unknown]
	): void {
		const outcome: ConsumerFailure = Object.freeze({
			status: "terminal",
			scope: "connection",
			reason,
			cause,
			...(recovery.length && { recoveryCause: recovery[0] }),
		});
		const affected: ConsumerLifetime[] = [];
		for (const owner of owners) {
			if (owner.commit(outcome)) affected.push(owner);
		}
		for (const owner of affected) owner.notify(outcome);
	}

	private finish(outcome: ConsumerOutcome): void {
		if (this.commit(Object.freeze(outcome))) this.notify(outcome);
	}

	private commit(outcome: ConsumerOutcome): boolean {
		if (this.current.status === "stopped" || this.current.status === "terminal")
			return false;

		this.current = outcome;
		this.completion.resolve(outcome);
		return true;
	}

	private notify(outcome: ConsumerOutcome): void {
		for (const listener of this.listeners)
			observeSafely(() => listener(outcome));
		this.listeners.clear();
	}
}
