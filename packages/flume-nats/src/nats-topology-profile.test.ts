import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	Topic,
	TopologyMismatchError,
} from "@joaofnds/flume";
import { ConsumerConfig, StreamConfig } from "@nats-io/jetstream";
import { addressFor, durableAddressFor } from "./nats-address";
import {
	durableConfig,
	NatsTopologyOptions,
	NatsTopologyProfile,
	streamConfig,
	validateDurable,
	validateStream,
} from "./nats-topology-profile";

const MiB = 1024 ** 2;
const DAY_MS = 86_400_000;

describe(NatsTopologyProfile, () => {
	it("defaults to three replicas, the largest budgets and a thirty second ack wait", () => {
		expect({ ...new NatsTopologyProfile() }).toEqual({
			replicas: 3,
			liveBytes: 768 * MiB,
			parkingBytes: 256 * MiB,
			ackWaitMs: 30000,
		});
	});

	it("runs the single-node test profile on one replica", () => {
		expect(
			new NatsTopologyProfile({ profile: "single-node-test" }).replicas,
		).toBe(1);
	});

	it.each([
		{ liveBytes: MAX_LIVE_FRAME_BYTES + 1024 },
		{ liveBytes: 768 * MiB },
		{ parkingBytes: MAX_PARKING_FRAME_BYTES + 1024 },
		{ parkingBytes: 256 * MiB },
		{ ackWaitMs: 15000 },
		{ ackWaitMs: 120000 },
		{ parkingRetentionMs: 1 },
		{ parkingRetentionMs: 365 * DAY_MS },
	] satisfies NatsTopologyOptions[])("accepts the bound %j", (options) => {
		expect(new NatsTopologyProfile(options)).toMatchObject(options);
	});

	it("lets the single-node test profile hold one-byte budgets", () => {
		expect(
			new NatsTopologyProfile({
				profile: "single-node-test",
				liveBytes: 1,
				parkingBytes: 1,
			}),
		).toMatchObject({ replicas: 1, liveBytes: 1, parkingBytes: 1 });
	});

	it.each([
		[
			{ profile: "clustered" },
			"nats.topology.profile",
			"replicated or single-node-test",
		],
		[
			{ liveBytes: MAX_LIVE_FRAME_BYTES + 1023 },
			"nats.topology.liveBytes",
			`an integer from ${MAX_LIVE_FRAME_BYTES + 1024} to ${768 * MiB}`,
		],
		[
			{ liveBytes: 768 * MiB + 1 },
			"nats.topology.liveBytes",
			`an integer from ${MAX_LIVE_FRAME_BYTES + 1024} to ${768 * MiB}`,
		],
		[
			{ profile: "single-node-test", liveBytes: 0 },
			"nats.topology.liveBytes",
			`an integer from 1 to ${768 * MiB}`,
		],
		[
			{ parkingBytes: MAX_PARKING_FRAME_BYTES + 1023 },
			"nats.topology.parkingBytes",
			`an integer from ${MAX_PARKING_FRAME_BYTES + 1024} to ${256 * MiB}`,
		],
		[
			{ parkingBytes: 256 * MiB + 1 },
			"nats.topology.parkingBytes",
			`an integer from ${MAX_PARKING_FRAME_BYTES + 1024} to ${256 * MiB}`,
		],
		[
			{ ackWaitMs: 14999 },
			"nats.topology.ackWaitMs",
			"an integer from 15000 to 120000",
		],
		[
			{ ackWaitMs: 120001 },
			"nats.topology.ackWaitMs",
			"an integer from 15000 to 120000",
		],
		[
			{ ackWaitMs: 30000.5 },
			"nats.topology.ackWaitMs",
			"an integer from 15000 to 120000",
		],
		[
			{ parkingRetentionMs: 0 },
			"nats.topology.parkingRetentionMs",
			`an integer from 1 to ${365 * DAY_MS}`,
		],
		[
			{ parkingRetentionMs: 365 * DAY_MS + 1 },
			"nats.topology.parkingRetentionMs",
			`an integer from 1 to ${365 * DAY_MS}`,
		],
		[
			{ parkingRetentionMs: 60000.5 },
			"nats.topology.parkingRetentionMs",
			`an integer from 1 to ${365 * DAY_MS}`,
		],
		[
			{ streamName: "orders" },
			"nats.topology.options",
			"a plain object with supported profile settings",
		],
		[
			{ maxAckPending: 10 },
			"nats.topology.options",
			"a plain object with supported profile settings",
		],
		[
			{ replicas: 1 },
			"nats.topology.options",
			"a plain object with supported profile settings",
		],
	])("rejects %j as %s", (options, field, requirement) => {
		expect(
			() => new NatsTopologyProfile(options as NatsTopologyOptions),
		).toThrow(new InvalidFlumeConfigurationError(field, requirement));
	});
});

describe(validateDurable, () => {
	const address = durableAddressFor(
		{
			topic: new Topic("orders"),
			name: "ship",
			namespace: "orders",
			delivery: DeliveryMode.Competing,
		},
		"g1",
		undefined,
	);
	const expected = durableConfig(address, 1, new NatsTopologyProfile(), {});

	it("declares a durable with a fixed ack-pending limit and no inactivity threshold", () => {
		expect(expected).toMatchObject({ max_ack_pending: 1000, num_replicas: 3 });
		expect(expected).not.toHaveProperty("inactive_threshold");
	});

	it("keeps the ack-pending limit fixed on the single-node test profile", () => {
		const profile = new NatsTopologyProfile({ profile: "single-node-test" });

		expect(durableConfig(address, 1, profile, {})).toMatchObject({
			max_ack_pending: 1000,
			num_replicas: 1,
		});
	});

	it("refuses a durable the server would remove after inactivity", () => {
		const actual = { ...expected, inactive_threshold: 60e9 } as ConsumerConfig;

		expect(() => validateDurable(actual, expected)).toThrow(
			new TopologyMismatchError(
				"nats.topology.consumer.inactive_threshold",
				"compatible with the registered topology",
			),
		);
	});
});

describe(validateStream, () => {
	const expected = streamConfig(
		addressFor(new Topic("orders"), "g1"),
		768 * MiB,
		1024,
		3,
		{},
	);

	it("refuses a stream whose consumer limits would remove inactive durables", () => {
		const actual = {
			...expected,
			consumer_limits: { inactive_threshold: 60e9 },
		} as StreamConfig;

		expect(() => validateStream(actual, expected)).toThrow(
			new TopologyMismatchError(
				"nats.topology.stream.consumer_limits",
				"compatible with the registered topology",
			),
		);
	});
});
