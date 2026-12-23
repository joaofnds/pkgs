import { ConsumerFailure } from "../ports/consumer-observation";
import { SubscriptionObservation } from "../ports/probe";

export type WorkerFailure = ConsumerFailure & SubscriptionObservation;

export type WorkerOutcome =
	| { readonly status: "stopped"; readonly cleanupErrors: readonly unknown[] }
	| (WorkerFailure & { readonly cleanupErrors: readonly unknown[] });
