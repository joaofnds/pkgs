import { untilAborted } from "../mechanism/until-aborted";
import { FlumeAlreadyStartedError } from "./flume-already-started-error";
import { FlumeBusyError } from "./flume-busy-error";
import { FlumeStoppedError } from "./flume-stopped-error";
import { DeadlineTimer } from "./reserved-deadline";

/** The one start, declaration or retirement an instance runs at a time, and the stop that interrupts it. */
export class InstanceWork {
	private readonly stopping = new AbortController();
	private started = false;
	private running?: Promise<void>;

	get stopped(): boolean {
		return this.stopping.signal.aborted;
	}

	requireIdle(): void {
		if (this.started) throw new FlumeAlreadyStartedError();

		if (this.running) throw new FlumeBusyError();

		this.stopping.signal.throwIfAborted();
	}

	/** Runs the one start an instance has, after which it is never idle again. */
	start(work: () => Promise<void>): Promise<void> {
		this.started = true;

		return this.occupy(work);
	}

	occupy(work: () => Promise<void>): Promise<void> {
		const running = work().finally(() => {
			this.running = undefined;
		});

		this.running = running;

		return running;
	}

	/** Hands `work` a signal that aborts at the timer's deadline, at the stop, or when the caller aborts. */
	async within<T>(
		timer: DeadlineTimer,
		caller: AbortSignal | undefined,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const sources = [timer.deadline, this.stopping.signal];

		if (caller) sources.push(caller);

		try {
			return await work(AbortSignal.any(sources));
		} finally {
			timer.cancel();
		}
	}

	/** Interrupts the running work and waits until it has ended or `deadline` aborts. */
	async stop(deadline: AbortSignal): Promise<void> {
		this.stopping.abort(new FlumeStoppedError());

		await Promise.allSettled([
			untilAborted(this.running ?? Promise.resolve(), deadline),
		]);
	}
}
