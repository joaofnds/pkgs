import assert from "node:assert/strict";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { RetryPolicy, Subscription, TopologyManifest } from "@joaofnds/flume";
import {
	BroadcastCredentialFence,
	DeploymentJournal,
} from "@joaofnds/flume/operator";
import {
	addressFor,
	NatsBroadcastGrant,
	NatsStreamsBroker,
	NatsTopology,
	natsClaimAddress,
	natsMemberWitnessAddress,
	natsReplayAddress,
} from "@joaofnds/flume-nats";
import {
	NatsTopologyOperator,
	natsBroadcastGrantOperator,
} from "@joaofnds/flume-nats/operator";
import {
	type JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { LocalJetStreamGeneration } from "./jetstream-generation-domain";
import { eventually } from "./local-broker-lab";

export async function broadcastSuccession(
	domain: LocalJetStreamGeneration,
	root: string,
) {
	const path = join(root, "broadcast");
	const journal = DeploymentJournal.create(path, "broadcast");
	const manifest = new TopologyManifest({
		generation: "BROADCAST",
		topics: [
			{
				name: "copies",
				subscriptions: [
					{
						name: "worker",
						delivery: "broadcast",
						instanceId: "east",
						startFrom: "beginning",
					},
				],
			},
		],
	});
	const member = manifest.topics[0].subscriptions[0];
	const profile = { liveBytes: 1024 ** 2, parkingBytes: 1024 ** 2 };
	const bootstrap = await domain.connection("nats-b", "admin-GREEN");
	const registration = await (async () => {
		try {
			const manager = await jetstreamManager(bootstrap);
			return await new NatsTopologyOperator(
				journal,
				manager,
				manifest,
				profile,
			).provision();
		} finally {
			await bootstrap.close();
		}
	})();
	const topology = new NatsTopology(manifest, registration, profile);
	const durable = topology.consumerReceipt(member);
	const live = addressFor(member.topic, manifest.generation);
	const parking = addressFor(member.parking, manifest.generation);
	const control = addressFor(member.parking, manifest.generation, "control");
	const replay = natsReplayAddress(member, manifest.generation);
	const witness = natsMemberWitnessAddress(manifest.generation, member);
	async function inspectDurables(manager: JetStreamManager) {
		// Live and replay elect their leaders independently after a credential fence restarts the servers.
		const consumers = await Promise.all([
			topology.inspectConsumer(manager, member),
			topology.inspectConsumer(manager, member, "replay"),
		]);
		for (const { cluster } of consumers) {
			assert.ok(cluster?.leader);
			assert.equal(
				cluster.replicas?.filter((r) => r.current && !r.offline).length,
				2,
			);
		}
	}
	let retireEnabled = true;
	const credentials: BroadcastCredentialFence<NatsBroadcastGrant> = {
		inventory: () => domain.memberInventory(),
		async retire(_change, inventory) {
			const current = await domain.memberInventory();
			if (retireEnabled && current.receipt === inventory.receipt) {
				await domain.retireMember();
				throw new Error(
					"administrative connection retired with ingress processes",
				);
			}
		},
		async verify(change, inventory) {
			const denied = [change.next.principal];
			if (change.previous) denied.push(change.previous.principal);
			await domain.verifyMemberRetired(inventory.receipt, denied);
			return inventory;
		},
	};
	const issue = async (
		owner: DeploymentJournal,
		principal: string,
		revision: number,
	) => {
		const admin = await eventually(() =>
			domain.connection("nats-b", "admin-GREEN"),
		);
		try {
			const manager = await eventually(async () => {
				const jsm = await jetstreamManager(admin);
				await inspectDurables(jsm);
				await jsm.streams.info(witness.stream.name);
				return jsm;
			});
			return await natsBroadcastGrantOperator(
				owner,
				manager,
				topology,
				credentials,
			).issue(member, principal, revision);
		} finally {
			await admin.close();
		}
	};
	const firstRevision = journal.status().revision;
	await assert.rejects(
		issue(journal, "broadcast-first", firstRevision),
		/administrative connection retired/,
	);
	const old = await issue(journal, "broadcast-first", firstRevision);
	const stateFile = join(path, "state.sqlite"),
		before = join(root, "before-transfer.sqlite"),
		latest = join(root, "current-transfer.sqlite");
	await copyFile(stateFile, before);
	const attach = async (grant: NatsBroadcastGrant, observed: string[]) => {
		const claim = natsClaimAddress(grant);
		await domain.allowMember(grant.principal, [
			"$JS.API.INFO",
			"$SYS.REQ.USER.INFO",
			parking.subject,
			control.subject,
			`$JS.API.STREAM.INFO.${control.stream.name}`,
			`$JS.API.STREAM.MSG.GET.${control.stream.name}`,
			`$JS.API.STREAM.MSG.GET.${parking.stream.name}`,
			`$JS.API.STREAM.INFO.${live.stream.name}`,
			`$JS.API.STREAM.INFO.${parking.stream.name}`,
			`$JS.API.CONSUMER.INFO.${live.stream.name}.${durable.durable}`,
			`$JS.API.CONSUMER.MSG.NEXT.${live.stream.name}.${durable.durable}`,
			`$JS.ACK.${live.stream.name}.${durable.durable}.>`,
			`$JS.API.STREAM.INFO.${replay.stream.name}`,
			`$JS.API.CONSUMER.INFO.${replay.stream.name}.${replay.durable}`,
			`$JS.API.CONSUMER.MSG.NEXT.${replay.stream.name}.${replay.durable}`,
			`$JS.ACK.${replay.stream.name}.${replay.durable}.>`,
			claim.subject,
			`$JS.API.STREAM.INFO.${claim.stream.name}`,
			`$JS.API.STREAM.INFO.${witness.stream.name}`,
		]);
		const raw = await eventually(() =>
			domain.connection("nats-c", grant.principal),
		);
		try {
			await eventually(async () => {
				const manager = await jetstreamManager(raw);
				const streams = [
					live.stream.name,
					parking.stream.name,
					control.stream.name,
					replay.stream.name,
					claim.stream.name,
					witness.stream.name,
				];
				for (const name of streams) {
					const info = await manager.streams.info(name);
					assert.equal(
						info.cluster?.replicas?.filter((replica) => replica.current).length,
						2,
					);
				}
				await inspectDurables(manager);
			});
			await assert.rejects(
				jetstream(raw).publish(witness.subject, "denied"),
				/permissions/i,
			);
		} finally {
			await raw.close();
		}
		const broker = new NatsStreamsBroker({
			nats: {
				...domain.options("nats-c", grant.principal),
				noAsyncTraces: false,
			},
			topology,
			broadcastGrants: [grant],
		});
		try {
			await broker.connect();
			const sub = new Subscription({
				...member,
				retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
				handler: { async handle() {} },
			});
			await broker.consume(sub, async (msg) => {
				await msg.ack();
				observed.push(msg.id);
			});
			return broker;
		} catch (error) {
			await broker.close();
			throw new Error(
				`managed broadcast attach failed at issuance ${grant.witness.sequence}`,
				{ cause: error },
			);
		}
	};
	const seen: string[] = [];
	await using cleanup = new AsyncDisposableStack();
	const original = await attach(old, seen);
	cleanup.defer(() => original.close());
	const publish = async (job: string, seq: number) => {
		const conn = await domain.connection("nats-c", "admin-GREEN");
		try {
			const ack = await jetstream(conn).publish(live.subject, job, {
				expect: { streamName: live.stream.name, lastSequence: seq - 1 },
				retries: 1,
			});
			assert.equal(ack.seq, seq);
		} finally {
			await conn.close();
		}
	};
	const revision = journal.status().revision;
	retireEnabled = false;
	await assert.rejects(
		issue(journal, "broadcast-next", revision),
		/prior ingress process still running/,
	);
	await publish("original", 1);
	await eventually(async () => assert.deepEqual(seen, ["1"]));
	retireEnabled = true;
	await assert.rejects(
		issue(journal, "broadcast-next", revision),
		/administrative connection retired/,
	);
	await eventually(async () =>
		assert.equal(original.lifetime.state.status, "terminal"),
	);
	const next = await issue(journal, "broadcast-next", revision);
	assert.deepEqual(next.witness, { ...old.witness, sequence: 2 });
	for (const node of domain.endpoints)
		await domain.assertDenied(node, old.principal);
	const observer = await domain.connection("nats-c", "admin-GREEN");
	cleanup.defer(() => observer.close());
	const manager = await jetstreamManager(observer);
	const position = await topology.inspectConsumer(manager, member);
	assert.equal(position.created, durable.created);
	assert.equal(position.ack_floor.stream_seq, 1);
	const state = await manager.streams.info(witness.stream.name);
	assert.equal(state.state.messages, 4);
	assert.equal(state.config.num_replicas, 3);
	assert.equal(state.created, old.witness.created);
	await copyFile(stateFile, latest);
	try {
		await copyFile(before, stateFile);
		const restored = DeploymentJournal.open(path, "broadcast");
		await assert.rejects(
			issue(restored, old.principal, firstRevision),
			/witness.current/,
		);
	} finally {
		await copyFile(latest, stateFile);
	}
	const foreign = DeploymentJournal.create(
		join(root, "foreign-issuer"),
		"broadcast",
	);
	assert.throws(
		() => natsBroadcastGrantOperator(foreign, manager, topology, credentials),
		/claim.authority/,
	);
	const newSeen: string[] = [];
	const successor = await attach(next, newSeen);
	cleanup.defer(() => successor.close());
	await publish("successor", 2);
	await eventually(async () => assert.deepEqual(newSeen, ["2"]));
	assert.deepEqual(seen, ["1"]);
	assert.equal(
		(await topology.inspectConsumer(manager, member)).ack_floor.stream_seq,
		2,
	);
	console.log(
		"JetStream broadcast transfer",
		JSON.stringify({
			replicas: 3,
			issued: next.witness.sequence,
			witnessRecords: state.state.messages,
			deniedOldEndpoints: domain.endpoints.length,
			positions: [...seen, ...newSeen],
			stableDurable: true,
			staleJournalRefused: true,
			foreignAuthorityRefused: true,
		}),
	);
}
