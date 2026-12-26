import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	PublishRefusedError,
	PublishUnknownError,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { rejectionOf, runThenCleanUp } from "@joaofnds/flume-test-support";

import { RedisBroker } from "../../src/redis-broker";
import { topicStreamKey } from "../../src/redis-keys";
import { BillingInstances } from "../support/billing-instances";
import { confirmingInstance } from "../support/confirming-instance";
import { ReplicatedServer } from "../support/replicated-server";

const random = new SystemRandom();

describe(RedisBroker, () => {
	describe("deduplicated retry over maxmemory", () => {
		let replicated: ReplicatedServer;
		const instances = new BillingInstances();

		beforeAll(async () => {
			replicated = await ReplicatedServer.start();
		}, 120_000);

		afterEach(async () => {
			await runThenCleanUp(
				() => replicated.resumeReplica(),
				[() => instances.stop()],
			);
		});

		afterAll(async () => {
			await replicated[Symbol.asyncDispose]();
		}, 120_000);

		it("refuses another instance's retry for memory while the replica that confirms it is paused, storing nothing more", async () => {
			const topic = `orders.${random.id()}`;
			const setup = {
				url: replicated.url,
				topic,
				confirm: { replicas: 1 },
				deduplication: true,
			};
			const flume = await confirmingInstance(instances, setup);
			const other = await confirmingInstance(instances, setup);
			await replicated.pauseReplica();
			const first = await rejectionOf(
				flume.emit(topic, { order: 1 }, { id: "order-1" }),
			);
			await using _memory = await replicated.primary.faults.overMaxmemory();

			const retry = await rejectionOf(
				other.emit(topic, { order: 1 }, { id: "order-1" }),
			);

			expect({
				first,
				retry,
				stored: await replicated.primary.client.xLen(
					topicStreamKey(new Topic(topic)),
				),
			}).toEqual({
				first: expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "deadline",
				}),
				retry: expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "memory",
				}),
				stored: 1,
			});
		});
	});
});
