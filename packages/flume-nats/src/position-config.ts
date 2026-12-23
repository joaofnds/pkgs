import { BrokerSetting, PositionResource, Subscription } from "@joaofnds/flume";
import { AckPolicy, ConsumerConfig, ConsumerInfo } from "@nats-io/jetstream";
import { millis, nanos } from "@nats-io/transport-node";

const UNSET = "unset";
const UNLIMITED = -1;

const POSITION_FIELDS = [
	"ack_policy",
	"max_deliver",
	"ack_wait",
	"max_ack_pending",
] as const;

type PositionConfig = Required<
	Pick<ConsumerConfig, (typeof POSITION_FIELDS)[number]>
>;

export function positionConfig({ leaseMs }: Subscription): PositionConfig {
	return {
		ack_policy: AckPolicy.Explicit,
		max_deliver: UNLIMITED,
		ack_wait: nanos(leaseMs),
		/** The server caps a consumer created without this at 1000 unacknowledged deliveries across every instance. */
		max_ack_pending: UNLIMITED,
	};
}

export function positionSettings(
	subscription: Subscription,
	{ config }: ConsumerInfo,
	consumer: "position" | "redrive",
): readonly BrokerSetting[] {
	const declared = positionConfig(subscription);
	const prefix = consumer === "redrive" ? "redrive." : "";

	return POSITION_FIELDS.map((field) => ({
		field: `${prefix}${field}`,
		declared: declared[field],
		actual: config[field] ?? UNSET,
	}));
}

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
