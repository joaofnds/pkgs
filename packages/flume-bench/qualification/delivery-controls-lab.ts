import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type DeliveredMessage,
	DeliveryAdmission,
	Envelope,
	EventId,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import {
	addressFor,
	NatsStreamsBroker,
	NatsTopology,
	natsReplayAddress,
} from "@joaofnds/flume-nats";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";
import {
	DeliveryLedger,
	FaultProxy,
	type LedgerDestination,
	LedgerEvidenceError,
	LostEventsError,
} from "@joaofnds/flume-test-support";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import {
	natsAdmin,
	natsRuntime,
	redisAdminUrl,
	redisUrl,
} from "../benchmark/bench-endpoints";
import {
	type Deployment,
	declarationFor,
	provisionNats,
	provisionRedis,
} from "../benchmark/bench-topology";
import { eventually } from "./local-broker-lab";
import { bounded } from "./workload-fleet";
import { type NativeRecord, openOracle } from "./workload-oracle";

export const topic = new Topic("controls");
export function frame(id: number) {
	return new Envelope({
		id: new EventId({ producer: "ingress", value: String(id) }),
		payload: Buffer.from(JSON.stringify(id)),
		dispatchedAt: new Date(),
	}).toBytes();
}

// Contenders in one Node process represent two independently deployed replicas.
function replica(deployment: Deployment, name: string) {
	const admission = new DeliveryAdmission();
	const manifest = new TopologyManifest(deployment.declaration);
	return deployment.system === "nats"
		? new NatsStreamsBroker({
				topology: new NatsTopology(
					manifest,
					deployment.registration,
					deployment.profile,
				),
				nats: deployment.runtime,
				idleHeartbeat: 500,
				concurrency: 1,
				admission,
			})
		: new RedisStreamsBroker({
				manifest,
				registration: deployment.registration,
				redis: { url: deployment.runtimeUrl },
				consumerName: name,
				readCount: 1,
				readTimeout: 100,
				admission,
				reclaim: deployment.reclaim,
			});
}

export async function setup(
	system: "redis" | "nats",
	cleanup: AsyncDisposableStack,
) {
	const declaration = declarationFor([
		{
			name: topic.name,
			subscriptions: ["complete", "audit"].map((name) => ({
				name,
				namespace: "ingress",
				startFrom: "beginning",
				execution: { slots: 1, handlerDeadlineMs: 2500 },
			})),
		},
	]);
	const fixture =
		system === "redis"
			? await provisionRedis(declaration, redisUrl, redisAdminUrl, {
					minIdleTime: 15000,
					interval: 1000,
				})
			: await provisionNats(
					declaration,
					natsRuntime,
					natsAdmin,
					768 * 1024 ** 2,
					256 * 1024 ** 2,
				);
	cleanup.defer(() => fixture.close());
	const identities = new Map<number, string>();
	const decode = (bytes: Uint8Array) => {
		const envelope = Envelope.parse(bytes);
		assert.equal(envelope.id.producer, "ingress");
		const payload = new JsonCodec().decode(envelope.payload);
		assert.ok(
			typeof payload === "object" &&
				payload !== null &&
				"ledgerKey" in payload &&
				"ledgerTopic" in payload &&
				payload.ledgerTopic === topic.name,
		);
		const key = Number(payload.ledgerKey);
		assert.ok(
			Number.isSafeInteger(key) && key > 0 && String(key) === payload.ledgerKey,
		);
		return { key, identity: envelope.id.key() };
	};
	const oracle = await openOracle(fixture.deployment, true, (data) => {
		const { key, identity } = decode(data);
		assert.ok(
			!identities.has(key),
			"multiple physical records for one publication",
		);
		identities.set(key, identity);
		return key;
	});
	cleanup.defer(() => oracle.close());
	const directory = await mkdtemp(join(tmpdir(), "flume-native-controls-"));
	cleanup.defer(() => rm(directory, { recursive: true, force: true }));
	const file = join(directory, "host.sqlite");
	const host = new DatabaseSync(file);
	cleanup.defer(() => host.close());
	host.exec(
		"PRAGMA synchronous=FULL; CREATE TABLE effects(event INTEGER, owner TEXT, position TEXT, eventId TEXT, deliveryCount INTEGER)",
	);
	const observer = new DatabaseSync(file, { readOnly: true });
	cleanup.defer(() => observer.close());
	const ledger = observer.prepare(
		"SELECT rowid AS receipt,owner,position,eventId,deliveryCount FROM effects WHERE event=? ORDER BY rowid",
	);
	const insert = host.prepare("INSERT INTO effects VALUES (?,?,?,?,?)");
	const native = new Map<number, NativeRecord>();
	const manifest = new TopologyManifest(declaration);
	async function broker(name: string) {
		const b = replica(fixture.deployment, name);
		cleanup.defer(() => b.close());
		await b.connect();
		return b;
	}
	let noWaiting = async () => {};
	if (system === "nats") {
		const nc = await connect({ ...natsAdmin, reconnect: false });
		cleanup.defer(() => nc.close());
		const manager = await jetstreamManager(nc),
			live = addressFor(topic, manifest.generation);
		const route = natsReplayAddress(
			manifest.member(topic, { namespace: "ingress", name: "complete" }),
			manifest.generation,
		);
		noWaiting = async () => {
			await eventually(async () => {
				const info = await manager.consumers.info(
					live.stream.name,
					route.durable,
				);
				assert.equal(info.num_waiting, 0, "previous finite pull still open");
			});
		};
	}
	const producer = await broker("producer");
	const ledgers = new Map<
		number,
		{ ledger: DeliveryLedger; destination: LedgerDestination }
	>();
	function subscription(name: string) {
		const member = manifest.member(topic, { namespace: "ingress", name });
		return new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		});
	}
	return {
		system,
		broker,
		producer,
		subscription,
		profile: oracle.profile,
		noWaiting,
		async closeDuringDial() {
			const d = fixture.deployment;
			let dials = 0;
			using wire = await FaultProxy.start(
				d.system === "redis" ? d.runtimeUrl : d.runtime.servers,
				() => dials++,
			);
			const url = new URL(
				d.system === "redis" ? d.runtimeUrl : d.runtime.servers,
			);
			url.host = new URL(wire.url).host;
			const broker = replica(
				d.system === "redis"
					? { ...d, runtimeUrl: url.href }
					: { ...d, runtime: { ...d.runtime, servers: url.href } },
				"handshake",
			);
			const waiting = wire.stallOn(d.system === "redis" ? "AUTH" : "CONNECT");
			const dial = Promise.allSettled([broker.connect()]);
			try {
				await bounded(waiting, 5000, "native handshake did not arrive");
				const lanes = d.system === "redis" ? 2 : 1;
				await eventually(async () =>
					assert.equal(wire.activeConnections, lanes),
				);
				const before = wire.activeConnections;
				await bounded(
					Promise.all([broker.close(), broker.close()]),
					5000,
					"close did not retire pending handshake",
				);
				wire.resume();
				await eventually(async () => assert.equal(wire.activeConnections, 0));
				const status = (await dial)[0].status,
					terminal = (await broker.lifetime.terminal).status;
				assert.equal(dials, lanes);
				assert.equal(status, "rejected");
				assert.equal(terminal, "stopped");
				return {
					dials,
					before,
					after: wire.activeConnections,
					status,
					terminal,
				};
			} finally {
				wire.resume();
				await broker.close();
			}
		},
		manifest,
		topic,
		effects: (id: number) => ledger.all(id),
		commit: (msg: DeliveredMessage, owner: string) => {
			const { key, identity } = decode(msg.body);
			insert.run(key, owner, msg.id, identity, msg.deliveryCount);
		},
		native: async (id: number, settled?: boolean) => {
			return eventually(async () => {
				const sample = await oracle.sample();
				for (const record of sample.added) native.set(record.id, record);
				const record = native.get(id);
				assert.ok(record, `missing native event ${id}`);
				const actual = sample.settledThrough.get("complete")?.(record.position);
				assert.equal(typeof actual, "boolean");
				if (settled !== undefined)
					assert.equal(actual, settled, `settlement for ${id}`);
				const eventId = identities.get(id);
				assert.ok(eventId);
				return {
					position: record.position,
					eventId,
					settled: actual,
				};
			});
		},
		async publish(id: number) {
			const ledger = new DeliveryLedger();
			const app = ledger.instance({
				namespace: "ingress",
				codec: new JsonCodec(),
				clock: new SystemClock(),
				broker: producer,
			});
			const destination = app.subscribe(topic.name, "complete", {
				startFrom: "beginning",
			});
			ledgers.set(id, { ledger, destination });
			await app.emit(topic.name, String(id));
			assert.equal(ledger.outcome(topic.name, String(id)), "confirmed");
		},
		async reconcile(
			id: number,
			expected: "healthy" | "lost-effect" | "later-duplicate",
		) {
			const entry = ledgers.get(id);
			assert.ok(entry);
			const receipts = ledger.all(id);
			for (const receipt of receipts) {
				assert.equal(
					receipt.eventId,
					identities.get(id),
					"receipt belongs to a different event",
				);
				entry.ledger.observe({
					destination: entry.destination,
					key: String(id),
					kind: "effect",
					recordId: String(receipt.receipt),
				});
			}
			const verify = entry.ledger.verify({ within: 0 });
			if (expected === "healthy") {
				await verify;
				return "verified";
			}
			if (expected === "lost-effect") {
				await assert.rejects(
					verify,
					(e) =>
						e instanceof LostEventsError &&
						[...e.missing.values()].flat().join() === String(id),
				);
				return "LostEventsError";
			}
			await assert.rejects(
				verify,
				(e) =>
					e instanceof LedgerEvidenceError &&
					e.key === String(id) &&
					e.reason === "multiple committed effects" &&
					e.destination.subscription === "complete",
			);
			return "LedgerEvidenceError";
		},
	};
}
export type ControlLab = Awaited<ReturnType<typeof setup>>;
