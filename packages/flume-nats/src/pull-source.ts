import { JetStreamDelivery } from "./nats-delivered-message";

export interface Pull extends AsyncIterable<JetStreamDelivery> {
	/** Ends the pull once the deliveries already on their way have arrived. */
	drain(): void;
	/** Ends the pull at once, so a delivery still on its way waits out its lease. */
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

export interface PulledStream {
	readonly source: PullSource;
	readonly stream: string;
}

export interface PulledStreams {
	readonly topic: PulledStream;
	readonly redrive?: PulledStream;
}
