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
	readonly redrive?: Route;
}
