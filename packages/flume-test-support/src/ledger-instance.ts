import { EventHandler, Flume, SubscribeOptions } from "@joaofnds/flume";
import { LedgerDestination } from "./ledger-destination";
import { LedgerEmission } from "./ledger-emission";

export interface LedgerEmitOptions {
	readonly payload?: unknown;
	readonly classifyFailure?: (
		error: unknown,
	) => "refused" | "rejected" | "unknown";
}

export interface LedgerSubscription {
	readonly topic: string;
	readonly name: string;
}

export interface LedgerSubscribeOptions extends SubscribeOptions {
	readonly handler?: EventHandler;
}

export interface LedgerInstance {
	readonly flume: Flume;
	subscribe(
		subscription: LedgerSubscription,
		options?: LedgerSubscribeOptions,
	): LedgerDestination;
	emit(emission: LedgerEmission, options?: LedgerEmitOptions): Promise<void>;
	/** How many times this instance asked the broker to record that the destination's subscription lost messages of unknown count, as it does when it recreates a position the broker removed, and again until the broker records it. Other instances' losses are not counted, though the subscription's gaps sum them. */
	reportedLosses(destination: LedgerDestination): number;
}
