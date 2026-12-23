import { DeliveryMode } from "./delivery-mode";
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
	static of(
		{ namespace, delivery, leaseMs, retry, parkingAgeMs }: Subscription,
		declaredAt: number,
	): SubscriptionEntry {
		const { maxAttempts } = retry;

		return new SubscriptionEntry(
			declaredProps({
				owner: namespace,
				declaredAt,
				settings: { delivery, leaseMs, maxAttempts, parkingAgeMs },
			}),
		);
	}

	static decode(bytes: Uint8Array): SubscriptionEntry {
		return new SubscriptionEntry(decodedProps(bytes, decodeSettings));
	}

	retire(): SubscriptionEntry {
		return new SubscriptionEntry({ ...this.props(), state: "retired" });
	}

	reconciledTo(
		declared: TopologyEntry<SubscriptionSettings>,
	): SubscriptionEntry {
		const { delivery } = this.settings;
		if (delivery !== declared.settings.delivery)
			throw new TopologyMismatchError({
				field: "delivery",
				requirement: `the recorded ${delivery}, since competing and broadcast positions are different broker resources`,
			});

		return new SubscriptionEntry({
			...this.props(),
			settings: declared.settings,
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
		(delivery === DeliveryMode.Competing ||
			delivery === DeliveryMode.Broadcast) &&
		isLeaseMs(leaseMs) &&
		isMaxAttempts(maxAttempts) &&
		isParkingAgeMs(parkingAgeMs)
	)
		return { delivery, leaseMs, maxAttempts, parkingAgeMs };

	throw new InvalidRecordEntryError("settings");
}
