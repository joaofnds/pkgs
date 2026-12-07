import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { untilAborted } from "../mechanism/until-aborted";
import { CancelTimer, Clock } from "../ports/clock";
import { TopologyDriftObservation } from "../ports/probe";
import {
	refusedPermission,
	TopologyReadRefusedError,
} from "../ports/topology-read-refused-error";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { Declarer } from "./declarer";
import { TopologyEnd } from "./topology-end";

/** What a subscription still waits for after a settle: its declaration, or a position the server refused to create. */
export type WaitReason = "declaration" | "position";

export interface DeclarationWaitOptions {
	readonly clock: Clock;
	/** The reason this wait settles its subscriptions again for. */
	readonly keeps: WaitReason;
	/** Takes a subscription that came to wait for the other reason. */
	readonly handOff: (subscription: Subscription, mode: DeclarationMode) => void;
	/** How long to wait before the declaration's next settle, after `failedSettles` settles that left a subscription waiting. */
	readonly delayMs: (failedSettles: number) => number;
	readonly declarer: Declarer;
	readonly admit: (
		subscription: Subscription,
		recorded: Pick<DeclarationOutcome, "terms" | "retentions">,
	) => Promise<void>;
	readonly end: (end: TopologyEnd) => void;
	readonly refuse: (
		subscription: Subscription,
		cause: InvalidDeclarationError | TopologyReadRefusedError,
	) => void;
	readonly failed: (subscription: Subscription, cause: unknown) => void;
	readonly drifted: (drift: readonly TopologyDriftObservation[]) => void;
}

export class DeclarationWait {
	private readonly timers = new Set<CancelTimer>();
	private readonly inFlight = new Set<Promise<void>>();
	private stopped = false;

	constructor(private readonly options: DeclarationWaitOptions) {}

	start(waiting: readonly Subscription[], mode: DeclarationMode): void {
		if (!this.stopped && waiting.length > 0)
			this.schedule({ waiting, mode, failedSettles: 0 });
	}

	stop(): void {
		this.stopped = true;
		for (const cancel of this.timers) cancel();
		this.timers.clear();
	}

	/** Waits for the settles in flight at the stop, which can still create a position and admit its subscription, and rejects with `signal`'s reason when it aborts first. */
	async drained(signal: AbortSignal): Promise<void> {
		if (this.inFlight.size === 0) return;

		await untilAborted(Promise.all(this.inFlight), signal);
	}

	private schedule(batch: Batch): void {
		const delayMs = this.options.delayMs(batch.failedSettles);
		const cancel = this.options.clock.after(delayMs, () => {
			this.timers.delete(cancel);
			const reread = this.reread(batch);
			const settled = () => this.inFlight.delete(reread);
			this.inFlight.add(reread);
			reread.then(settled, settled);
		});
		this.timers.add(cancel);
	}

	private async reread({ waiting, mode, failedSettles }: Batch): Promise<void> {
		const remaining: Subscription[] = [];
		for (const subscription of waiting)
			if (await this.stillWaiting(subscription, mode))
				remaining.push(subscription);

		if (!this.stopped && remaining.length > 0)
			this.schedule({
				waiting: remaining,
				mode,
				failedSettles: failedSettles + 1,
			});
	}

	private async stillWaiting(
		subscription: Subscription,
		mode: DeclarationMode,
	): Promise<boolean> {
		try {
			const reason = await this.admitDeclared(subscription, mode);
			if (reason === undefined) return false;
			if (reason === this.options.keeps) return true;

			this.options.handOff(subscription, mode);
			return false;
		} catch (cause) {
			if (
				cause instanceof InvalidDeclarationError ||
				refusedPermission(cause)
			) {
				this.options.refuse(subscription, cause);
				return false;
			}

			this.options.failed(subscription, cause);
			return true;
		}
	}

	private async admitDeclared(
		subscription: Subscription,
		mode: DeclarationMode,
	): Promise<WaitReason | undefined> {
		const declaration = { topics: [], subscriptions: [subscription] };
		const outcome =
			mode === "verify"
				? await this.options.declarer.verify(declaration)
				: await this.options.declarer.declareToStart(declaration);
		this.options.drifted(outcome.drift);
		if (outcome.waiting.length > 0) return "declaration";
		if (outcome.refusedPositions.length > 0) return "position";

		const [end] = outcome.ended;
		if (end) this.options.end(end);
		else await this.options.admit(subscription, outcome);
		return undefined;
	}
}

interface Batch {
	readonly waiting: readonly Subscription[];
	readonly mode: DeclarationMode;
	readonly failedSettles: number;
}
