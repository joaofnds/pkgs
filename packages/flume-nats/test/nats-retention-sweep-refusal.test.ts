import { beforeAll, describe, expect, it } from "bun:test";

import {
	SystemClock,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import {
	SubscriptionAddress,
	SweepRefusedError,
} from "@joaofnds/flume/adapter";
import { ClosedConnectionError } from "@nats-io/transport-node";

import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { labelPrintOf } from "./support/label-print-of";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { topicSweep } from "./support/topic-sweep";
import { uniqueTopic } from "./support/unique-topic";

describe(NatsRetentionSweep, () => {
	describe("when its connection closes before the server answers", () => {
		const topic = uniqueTopic();
		const subscription: SubscriptionAddress = labelPrintOf(topic);
		let cutOff: NatsRetentionSweep;

		beforeAll(async () => {
			const inspector = await JetStreamInspector.connect();

			cutOff = retentionSweepOver(inspector, new SystemClock());
			await inspector.close();
		});

		it.each([
			{
				step: "sweep a topic",
				run: () => cutOff.sweep(topicSweep(topic, 0)),
			},
			{
				step: "delete an instance's position",
				run: () =>
					cutOff.deleteInstancePosition({
						subscription,
						instanceId: "00000000000000aa",
					}),
			},
		])("refuses to $step as unavailable", async ({ run }) => {
			expect(await rejectionOf(run())).toEqual(
				expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "unavailable",
					cause: expect.any(ClosedConnectionError),
				}),
			);
		});

		it("refuses to read a topic's gaps as disconnected", async () => {
			expect(await rejectionOf(cutOff.gaps(topic))).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
					cause: expect.any(ClosedConnectionError),
				}),
			);
		});

		it("refuses to record a loss as unavailable", async () => {
			expect(
				await rejectionOf(cutOff.recordLoss(subscription, "messages")),
			).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
					cause: expect.any(ClosedConnectionError),
				}),
			);
		});
	});
});
