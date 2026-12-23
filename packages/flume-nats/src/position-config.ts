import { BrokerSetting, PositionResource, Subscription } from "@joaofnds/flume";
import { AckPolicy, ConsumerConfig, ConsumerInfo } from "@nats-io/jetstream";
import { millis, nanos } from "@nats-io/transport-node";

const UNSET = "unset";

/** The server caps a consumer created without this at 1000 unacknowledged deliveries across every instance. */
const UNLIMITED_ACK_PENDING = -1;

/** The settings a reconcile changes in place. */
interface ReconciledConfig {
	readonly ack_wait: number;
	readonly max_ack_pending: number;
}

export function reconciledConfig({ leaseMs }: Subscription): ReconciledConfig {
	return { ack_wait: nanos(leaseMs), max_ack_pending: UNLIMITED_ACK_PENDING };
}

export function positionConfig(
	subscription: Subscription,
): Partial<ConsumerConfig> {
	return {
		...reconciledConfig(subscription),
		ack_policy: AckPolicy.Explicit,
		max_deliver: -1,
	};
}

export function positionSettings(
	subscription: Subscription,
	{ config }: ConsumerInfo,
	consumer: "position" | "redrive",
): readonly BrokerSetting[] {
	const declared = reconciledConfig(subscription);
	const prefix = consumer === "redrive" ? "redrive." : "";

	return [
		{
			field: `${prefix}ack_wait`,
			declared: declared.ack_wait,
			actual: config.ack_wait ?? UNSET,
		},
		{
			field: `${prefix}max_ack_pending`,
			declared: declared.max_ack_pending,
			actual: config.max_ack_pending ?? UNSET,
		},
	];
}

/** A position whose lease is the shortest ack wait of its consumers, and none when no consumer reports one. */
export function presentPosition(
	settings: readonly BrokerSetting[],
	consumers: readonly ConsumerInfo[],
): PositionResource {
	const ackWaits = consumers.flatMap(({ config }) => config.ack_wait ?? []);
	if (ackWaits.length === 0) return { kind: "present", settings };

	return {
		kind: "present",
		settings,
		leaseMs: millis(Math.min(...ackWaits)),
	};
}
