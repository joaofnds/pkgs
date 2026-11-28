import assert from "node:assert/strict";
import {
	DeadLetter,
	Flume,
	JsonCodec,
	JsonRecord,
	SystemClock,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { createClient, RESP_TYPES } from "redis";

import { REDIS_URL } from "../test/support/endpoint";

const {
	RedisAddresses,
	RedisStreamsBroker,
	RedisTopologyAdmin,
}: typeof import("../src/index") = require("@joaofnds/flume-redis");

async function main() {
	const url = REDIS_URL;
	const admin = createClient({ url, RESP: 2 }).withTypeMapping({
		[RESP_TYPES.BLOB_STRING]: Buffer,
	});
	await admin.connect();
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => admin.close());
	try {
		const manifest = new TopologyManifest({
			generation: crypto.randomUUID(),
			topics: [
				{
					name: "jobs",
					subscriptions: [{ namespace: "qualification", name: "always-fails" }],
				},
			],
		});
		const member = manifest.topics[0].subscriptions[0];
		const operator = new RedisTopologyAdmin(
			admin,
			manifest,
			crypto.randomUUID(),
		);
		const registration = await operator.provisionRoutes();
		await operator.enroll(member, await operator.captureFrontier(member));
		const broker = new RedisStreamsBroker({
			redis: { url },
			manifest,
			registration,
		});
		cleanup.defer(() => broker.close());
		await broker.connect();
		const completion = Promise.withResolvers<number>();
		const probe = new FakeProbe();
		const app = new Flume({
			namespace: "qualification",
			broker,
			probe,
			codec: new JsonCodec(),
			clock: new SystemClock(),
		});
		cleanup.defer(() => app.stop());
		const counts: number[] = [],
			failedAt: number[] = [];
		const onDeadLetter = probe.deadLettered.bind(probe);
		probe.deadLettered = (...args) => {
			onDeadLetter(...args);
			completion.resolve(performance.now());
		};
		app.on(member, {
			async handle(event) {
				counts.push(event.deliveryCount);
				failedAt.push(performance.now());
				throw new Error("Persistent qualification failure");
			},
		});
		await app.start();
		const timer = setTimeout(
			() =>
				completion.reject(
					new Error("default Redis parking took longer than 175s"),
				),
			175000,
		);
		cleanup.defer(() => clearTimeout(timer));
		await app.emit(
			member.topic.name,
			new JsonRecord([["job", "never-succeeds"]]),
		);
		const confirmedAt = await completion.promise;
		const addresses = new RedisAddresses(manifest.generation);
		const records = await admin.xRange(
			addresses.stream(member.parking),
			"-",
			"+",
		);
		assert(records && records.length === 1, "expected one parked record");
		const [record] = records;
		const dead = DeadLetter.parse(record.message.payload);
		const group = addresses.group(member, "");
		const { pending } = await admin.xPending(
			addresses.stream(member.topic),
			group,
		);
		assert.deepEqual(counts, [1, 2, 3, 4, 5]);
		assert.equal(dead.details.deliveryCount, 6);
		assert.equal(dead.details.handlerInvoked, false);
		assert.equal(pending, 0);
		console.log(
			JSON.stringify({
				system: "redis",
				failureToConfirmedParkingMs: Math.round(confirmedAt - failedAt[0]),
				handlerFailureOffsetsMs: failedAt.map((at) =>
					Math.round(at - failedAt[0]),
				),
				handlerDeliveryCounts: counts,
				parkingDeliveryCount: dead.details.deliveryCount,
				pending,
			}),
		);
	} finally {
		await cleanup.disposeAsync();
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
