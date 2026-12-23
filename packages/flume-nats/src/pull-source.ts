import { JetStreamDelivery } from "./nats-delivered-message";

export interface Pull extends AsyncIterable<JetStreamDelivery> {
	stop(): void;
}

export interface PullRequest {
	readonly batch: number;
	readonly expiresMs: number;
}

export interface PullSource {
	pull(request: PullRequest): Pull;
	/** Rejects with the server's refusal when the consumer the source pulls from is gone. */
	lookup(): Promise<unknown>;
}

export interface Route {
	readonly source: PullSource;
	readonly stream: string;
}

export interface Routes {
	readonly topic: Route;
	/** A competing subscription's, pulled first on every cycle, so its source answers with what it holds ready instead of waiting for more. */
	readonly redrive?: Route;
}
