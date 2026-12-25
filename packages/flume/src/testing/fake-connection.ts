import { untilAborted } from "../mechanism/until-aborted";
import { BrokerClosedError } from "../ports/broker-closed-error";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { pendingUntil } from "./pending-until";

export class FakeConnection {
	private isConnected = false;
	private connections = 0;
	private closed = new AbortController();
	private holdingDials = false;
	private dialError: unknown;
	private dial?: AbortController;
	private holdingCloses = false;
	private readonly closeHeld = Promise.withResolvers<void>();
	private closeInProgress?: PromiseWithResolvers<void>;
	private closeError: unknown;

	constructor(private readonly instanceId: string) {}

	get connected(): boolean {
		return this.isConnected;
	}

	get dialFailure(): unknown {
		return this.dialling ? this.dialError : undefined;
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

	holdDials(): void {
		this.holdingDials = true;
	}

	failDialsWith(error: unknown): void {
		this.holdingDials = true;
		this.dialError = error;
	}

	holdCloses(): void {
		this.holdingCloses = true;
	}

	untilCloseHeld(): Promise<void> {
		return this.closeHeld.promise;
	}

	failClosesWith(error: unknown): void {
		this.closeError = error;
	}

	restoreCloses(): void {
		this.closeError = undefined;
	}

	async dialled(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();

		const dial = new AbortController();
		const cut = AbortSignal.any([signal, dial.signal]);

		this.dial = dial;

		await this.dialAnswered(cut);

		cut.throwIfAborted();

		this.establish();
	}

	establish(): void {
		if (this.closed.signal.aborted) this.closed = new AbortController();

		this.dial = undefined;
		this.isConnected = true;
		this.connections += 1;
	}

	drop(): void {
		this.isConnected = false;
	}

	async close(signal: AbortSignal): Promise<void> {
		if (this.closeError !== undefined) throw this.closeError;

		if (this.holdingCloses && this.isConnected) {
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

	private async dialAnswered(cut: AbortSignal): Promise<void> {
		if (this.holdingDials) await pendingUntil(cut);
	}

	private async closeAnswered(
		closing: PromiseWithResolvers<void>,
		signal: AbortSignal,
	): Promise<void> {
		this.closeHeld.resolve();
		try {
			await untilAborted(closing.promise, signal);
		} catch (cause) {
			closing.resolve();
			this.closeInProgress = undefined;

			throw new CloseIncompleteError({
				outstanding: ["fake connection"],
				cause,
			});
		}
	}
}
