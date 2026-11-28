import { it } from "bun:test";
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
	await deliveryEvidenceScenario({
		seed: 17,
		topic: uniqueTopic(),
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
		async settled({ topic, subscription }) {
			const groups = await observer.maint.xInfoGroups(topic);
			const group = groups.find(
				({ name }) => String(name) === `flume:${subscription}`,
			);

			return group?.pending === 0 && group.lag === 0;
		},
		async parking({ topic, subscription }) {
			const entries = await observer.entries(`${topic}:dead:${subscription}`);

			return entries.map(({ id, payload }) => ({ id, body: payload }));
		},
	});
}, 12_000);
