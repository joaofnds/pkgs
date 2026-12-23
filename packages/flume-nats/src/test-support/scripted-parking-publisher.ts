import { Bytes, SubscriptionAddress } from "@joaofnds/flume";
import { ParkingPublisher } from "../nats-delivered-message";

export interface PublishedDeadLetter {
	readonly subscription: SubscriptionAddress;
	readonly frame: Bytes;
	readonly messageId: string;
}

export class ScriptedParkingPublisher implements ParkingPublisher {
	readonly published: PublishedDeadLetter[] = [];
	private readonly stores: PromiseWithResolvers<void>[] = [];

	publish(
		subscription: SubscriptionAddress,
		frame: Bytes,
		messageId: string,
		signal: AbortSignal,
	): Promise<void> {
		this.published.push({ subscription, frame, messageId });

		const store = Promise.withResolvers<void>();

		this.stores.push(store);
		signal.addEventListener("abort", () => store.reject(signal.reason));

		return store.promise;
	}

	confirm(): void {
		for (const store of this.stores.splice(0)) store.resolve();
	}

	refuse(cause: unknown): void {
		for (const store of this.stores.splice(0)) store.reject(cause);
	}
}
