import { expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { deliveryEvidenceScenario } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { streamFor, subjectFor } from "../src/nats-address";
import { competingAddress, LIVE_STREAM } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

it("reconciles committed effects and retained parking after restarting JetStream consumers (seed 28)", async () => {
	await using harness = await NatsHarness.start();
	const proxy = await harness.proxy();
	await deliveryEvidenceScenario({
		seed: 28,
		topic: uniqueTopic(),
		quietFor: 2100,
		open: (phase) =>
			harness.startBroker(
				phase === "initial" ? { servers: proxy.url, reconnect: false } : {},
			),
		cut() {
			proxy.refuseNew();
			proxy.sever();
		},
		async settled({ topic, namespace, subscription }) {
			const sub = new Subscription({
				topic: new Topic(topic),
				namespace,
				name: subscription,
				handler: { async handle() {} },
				delivery: DeliveryMode.Competing,
				retry: new RetryPolicy({ maxAttempts: 1 }),
			});
			const info = await harness.jsm.consumers.info(
				LIVE_STREAM.name,
				competingAddress(sub).durable,
			);

			return info.num_ack_pending === 0 && info.num_pending === 0;
		},
		async parking({ topic, namespace, subscription }) {
			const stream = streamFor(undefined, "parking");
			const subject = subjectFor(
				new Topic(topic, {
					namespace,
					subscription,
					delivery: DeliveryMode.Competing,
				}),
			);
			const info = await harness.jsm.streams
				.info(stream.name, { subjects_filter: subject })
				.catch((error: unknown) => {
					if (
						error instanceof JetStreamApiError &&
						error.code === JetStreamApiCodes.StreamNotFound
					) {
						return undefined;
					}
					throw error;
				});
			const count = info?.state.subjects?.[subject] ?? 0;
			if (count === 0) return [];

			expect(count).toBe(1);
			const parked = await harness.jsm.streams.getMessage(stream.name, {
				last_by_subj: subject,
			});
			if (!parked) throw new Error("retained parking record disappeared");

			return [{ id: String(parked.seq), body: parked.data }];
		},
	});
}, 12_000);
