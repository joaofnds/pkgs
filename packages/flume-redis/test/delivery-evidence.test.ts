import { it } from "bun:test";
import { DeliveryMode, Topic } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import {
	deliveryEvidenceScenario,
	FaultProxy,
} from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src/index";
import { BrokerHarness, REDIS_URL } from "./support/harness";

it("reconciles committed effects and retained parking after restarting Redis consumers (seed 17)", async () => {
	await using observer = await BrokerHarness.start();
	using proxy = await FaultProxy.start(REDIS_URL);
	const topic = uniqueTopic();
	await observer.provision(
		new Topic(topic, {
			namespace: "ledger",
			subscription: "receipt",
			delivery: DeliveryMode.Competing,
		}),
	);
	await deliveryEvidenceScenario({
		seed: 17,
		topic,
		quietFor: 250,
		async open(phase) {
			const broker = new RedisStreamsBroker({
				redis: {
					url: phase === "initial" ? proxy.url : REDIS_URL,
					socket: { connectTimeout: 1000, reconnectStrategy: false },
				},
				readCount: 1,
				readTimeout: 100,
				reclaim: {
					interval: 50,
					minIdleTime: 100,
					throughputThreshold: 1_000_000,
				},
			});
			await broker.connect();

			return broker;
		},
		cut() {
			proxy.refuseNew();
			proxy.sever();
		},
		async settled({ topic, namespace, subscription }) {
			const groups = await observer.maint.xInfoGroups(observer.stream(topic));
			const expected = observer.group(topic, subscription, { namespace });
			const group = groups.find(({ name }) => String(name) === expected);

			return group?.pending === 0 && group.lag === 0;
		},
		async parking({ topic, namespace, subscription }) {
			const entries = await observer.entries(
				new Topic(topic, {
					namespace,
					subscription,
					delivery: DeliveryMode.Competing,
				}),
			);

			return entries.map(({ id, payload }) => ({ id, body: payload }));
		},
	});
}, 12_000);
