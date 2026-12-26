import {
	BrokerSetting,
	PresentPosition,
	Subscription,
} from "@joaofnds/flume/adapter";
import { AckPolicy, ConsumerConfig, ConsumerInfo } from "@nats-io/jetstream";
import { millis, nanos } from "@nats-io/transport-node";

import { UNLIMITED } from "./unlimited";

const UNSET = "unset";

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
		actual: heldSetting(config, field),
	}));
}

function heldSetting(
	config: ConsumerConfig,
	field: keyof PositionConfig,
): string | number {
	const setting = config[field];
	if (setting === undefined) return UNSET;

	return setting;
}

export function presentPosition(
	settings: readonly BrokerSetting[],
	consumers: readonly ConsumerInfo[],
): PresentPosition {
	const ackWaits = consumers.flatMap(({ config }) => config.ack_wait ?? []);
	if (ackWaits.length === 0) return { kind: "present", settings };

	return {
		kind: "present",
		settings,
		leaseMs: millis(Math.min(...ackWaits)),
	};
}
