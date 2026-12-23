import { Topic } from "../domain/topic";
import { ConsumerFailure } from "../ports/consumer-observation";

export interface WorkerFailure extends ConsumerFailure {
	readonly topic: Topic;
	readonly subscription: string;
	readonly namespace: string;
}

export type WorkerOutcome =
	| { readonly status: "stopped"; readonly cleanupErrors: readonly unknown[] }
	| (WorkerFailure & { readonly cleanupErrors: readonly unknown[] });
