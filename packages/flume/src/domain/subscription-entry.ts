import { DeliveryMode, isDeliveryMode } from "./delivery-mode";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { isMaxAttempts } from "./retry-policy";
import { isLeaseMs, isParkingAgeMs, Subscription } from "./subscription";
import {
	declaredProps,
	decodedProps,
	EntryFields,
	TopologyEntry,
} from "./topology-entry";
import { TopologyMismatchError } from "./topology-mismatch-error";

export type SubscriptionSettings = {
	readonly delivery: DeliveryMode;
	readonly leaseMs: number;
	readonly maxAttempts: number;
	readonly parkingAgeMs: number;
};

export class SubscriptionEntry extends TopologyEntry<SubscriptionSettings> {
	static of(subscription: Subscription, declaredAt: number): SubscriptionEntry {
		return new SubscriptionEntry(
			declaredProps({
				owner: subscription.namespace,
				declaredAt,
				settings: SubscriptionEntry.settingsOf(subscription),
			}),
		);
	}

	static settingsOf({
		delivery,
		leaseMs,
		retry,
		parkingAgeMs,
	}: Subscription): SubscriptionSettings {
		const { maxAttempts } = retry;

		return { delivery, leaseMs, maxAttempts, parkingAgeMs };
	}

	static decode(bytes: Uint8Array): SubscriptionEntry {
		return new SubscriptionEntry(decodedProps(bytes, decodeSettings));
	}

	retire(): SubscriptionEntry {
		return new SubscriptionEntry({ ...this.props(), state: "retired" });
	}

	reconciledTo(subscription: Subscription): SubscriptionEntry {
		const { delivery } = this.settings;
		if (delivery !== subscription.delivery) {
			throw new TopologyMismatchError({
				field: "delivery",
				requirement: `the recorded ${delivery}, since competing and broadcast positions are different broker resources`,
			});
		}

		return new SubscriptionEntry({
			...this.props(),
			settings: SubscriptionEntry.settingsOf(subscription),
		});
	}
}

function decodeSettings({
	delivery,
	leaseMs,
	maxAttempts,
	parkingAgeMs,
}: EntryFields): SubscriptionSettings {
	if (
		isDeliveryMode(delivery) &&
		isLeaseMs(leaseMs) &&
		isMaxAttempts(maxAttempts) &&
		isParkingAgeMs(parkingAgeMs)
	) {
		return { delivery, leaseMs, maxAttempts, parkingAgeMs };
	}

	throw new InvalidRecordEntryError("settings");
}
