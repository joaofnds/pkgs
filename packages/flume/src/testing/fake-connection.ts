import { untilAborted } from "../mechanism/until-aborted";
import { BrokerClosedError } from "../ports/broker-closed-error";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { Injected } from "./injected";
import { InjectedError } from "./injected-error";
import { InjectedHold } from "./injected-hold";

export class FakeConnection {
	private isConnected = false;
	private connections = 0;
	private closed = new AbortController();
	private readonly dialHold = new InjectedHold();
	private readonly dialErrors = new InjectedError();
	private dial?: AbortController;
	private readonly closeHold = new Injected<true>();
	private readonly closeHeld = Promise.withResolvers<void>();
	private closeInProgress?: PromiseWithResolvers<void>;
	private readonly closeErrors = new InjectedError();

	constructor(private readonly instanceId: string) {}

	get connected(): boolean {
		return this.isConnected;
	}

	get dialFailure(): unknown {
		return this.dialling ? this.dialErrors.maybeError() : undefined;
	}

	get dialling(): boolean {
		return this.dial !== undefined;
	}

	get closing(): boolean {
		return this.closeInProgress !== undefined;
	}

	get name(): string {
		return `${this.instanceId}:${this.connections}`;
	}

	get untilClosed(): AbortSignal {
		return this.closed.signal;
	}

	holdDials(): () => void {
		return this.dialHold.inject();
	}

	failDialsWith(error: unknown): () => void {
		const release = this.dialHold.inject();
		const undo = this.dialErrors.inject(error);

		return () => {
			undo();
			release();
		};
	}

	holdCloses(): () => void {
		const undo = this.closeHold.inject(true);

		return () => {
			undo();
			this.endHeldClose();
		};
	}

	untilCloseHeld(): Promise<void> {
		return this.closeHeld.promise;
	}

	failClosesWith(error: unknown): () => void {
		return this.closeErrors.inject(error);
	}

	async dialled(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();

		const dial = new AbortController();
		const cut = AbortSignal.any([signal, dial.signal]);

		this.dial = dial;

		await untilAborted(this.dialHold.untilReleased(), cut);

		cut.throwIfAborted();

		this.establish();
	}

	establish(): void {
		if (this.closed.signal.aborted) this.closed = new AbortController();

		this.dial = undefined;
		this.isConnected = true;
		this.connections += 1;
	}

	drop(): () => void {
		const untilClosed = this.untilClosed;

		this.isConnected = false;

		return () => {
			if (!untilClosed.aborted) this.establish();
		};
	}

	async close(signal: AbortSignal): Promise<void> {
		this.closeErrors.throwIfInjected();

		if (this.closeHold.maybeValue() && this.isConnected) {
			this.closeInProgress = Promise.withResolvers<void>();
		}

		this.dial?.abort(new BrokerClosedError());
		this.dial = undefined;
		this.closed.abort(new BrokerClosedError());
		this.isConnected = false;

		if (this.closeInProgress) {
			await this.closeAnswered(this.closeInProgress, signal);
		}
	}

	requireReadable(): void {
		if (!this.isConnected) throw new TopologyReadRefusedError("disconnected");
	}

	requireWritable(): void {
		if (!this.isConnected) throw new TopologyWriteRefusedError("unavailable");
	}

	requireConfirming(): void {
		if (!this.isConnected) throw new SettlementUnconfirmedError();
	}

	private async closeAnswered(
		closing: PromiseWithResolvers<void>,
		signal: AbortSignal,
	): Promise<void> {
		this.closeHeld.resolve();
		try {
			await untilAborted(closing.promise, signal);
		} catch (cause) {
			this.endHeldClose();

			throw new CloseIncompleteError({
				outstanding: ["fake connection"],
				cause,
			});
		}
	}

	private endHeldClose(): void {
		this.closeInProgress?.resolve();
		this.closeInProgress = undefined;
	}
}
