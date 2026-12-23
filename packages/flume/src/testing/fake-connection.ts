import { untilAborted } from "../mechanism/until-aborted";
import { BrokerClosedError } from "../ports/broker-closed-error";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { pendingUntil } from "./pending-until";

/** A fake broker's connection to its server, which a test can drop, hold while it opens or closes, or fail to close. */
export class FakeConnection {
	private isConnected = false;
	private connections = 0;
	private closed = new AbortController();
	private holdingDials = false;
	private dial?: AbortController;
	private holdingCloses = false;
	private readonly closeHeld = Promise.withResolvers<void>();
	private closing?: PromiseWithResolvers<void>;
	private closeError: unknown;

	constructor(private readonly instanceId: string) {}

	get connected(): boolean {
		return this.isConnected;
	}

	get dialling(): boolean {
		return this.dial !== undefined;
	}

	/** Differs each time the connection is made again. */
	get name(): string {
		return `${this.instanceId}:${this.connections}`;
	}

	/** Aborts with `BrokerClosedError` once the broker closes. */
	get untilClosed(): AbortSignal {
		return this.closed.signal;
	}

	holdDials(): void {
		this.holdingDials = true;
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

	/** Resolves once the server would answer the dial. */
	async dialled(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();

		if (!this.holdingDials) return;

		this.dial = new AbortController();
		await pendingUntil(AbortSignal.any([signal, this.dial.signal]));
	}

	establish(): void {
		if (this.closed.signal.aborted) this.closed = new AbortController();

		this.isConnected = true;
		this.connections += 1;
	}

	drop(): void {
		this.isConnected = false;
	}

	async close(signal: AbortSignal): Promise<void> {
		if (this.closeError !== undefined) throw this.closeError;

		if (this.holdingCloses && this.isConnected)
			this.closing = Promise.withResolvers<void>();
		this.dial?.abort(new BrokerClosedError());
		this.dial = undefined;
		this.closed.abort(new BrokerClosedError());
		this.isConnected = false;

		if (this.closing) await this.closeAnswered(this.closing, signal);
	}

	requireReadable(): void {
		if (!this.isConnected) throw new TopologyReadRefusedError("disconnected");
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
			closing.resolve();
			this.closing = undefined;
			throw new CloseIncompleteError({
				outstanding: ["fake connection"],
				cause,
			});
		}
	}
}
