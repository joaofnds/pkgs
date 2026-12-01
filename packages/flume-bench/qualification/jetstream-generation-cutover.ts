import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Envelope, Flume, LoggingProbe } from "@joaofnds/flume";
import {
	DeploymentJournal,
	GenerationCutover,
	type GenerationIntent,
} from "@joaofnds/flume/operator";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { reportFailure } from "./failure-report";
import { replayRecord } from "./generation-replay-coverage";
import { broadcastSuccession } from "./jetstream-generation-broadcast";
import { killPartiallyAdmittedController } from "./jetstream-generation-controller";
import { LocalJetStreamGeneration } from "./jetstream-generation-domain";
import {
	clock,
	codec,
	frame,
	JetStreamGenerationJobs,
	namespace,
} from "./jetstream-generation-jobs";
import { GenerationDeliveryProbe } from "./jetstream-generation-probe";
import { JetStreamGenerationWitness } from "./jetstream-generation-witness";
import { eventually, LocalBrokerLab } from "./local-broker-lab";

async function run() {
	const lab = await LocalBrokerLab.local();
	const root = await mkdtemp(join(tmpdir(), "flume-nats-generation-"));
	console.log(
		"Disposable JetStream generation qualification",
		lab.project,
		root,
	);
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(root, { recursive: true, force: true }));
	const db = cleanup.use(new DatabaseSync(join(root, "host.sqlite")));
	const jobs = new JetStreamGenerationJobs(db);
	const backup = cleanup.use(
		new DatabaseSync(join(root, "receipt-backup.sqlite")),
	);
	backup.exec(
		"CREATE TABLE receipts(generation TEXT,job TEXT,PRIMARY KEY(generation,job))",
	);
	// Three further confirmed entries leave unread work beyond the SDK's two-message pull.
	const outbox = [
		"held",
		"done",
		"overlap",
		"queued",
		"unread",
		"buffered-unknown",
	];
	const migrated = outbox.filter((job) => job !== "done");
	const partialSeq = migrated.length + 1;
	const lastSeq = partialSeq + 1;
	const journalPath = join(root, "authority");
	const journal = DeploymentJournal.create(journalPath, "jobs");
	const supervisor = cleanup.use(
		new DatabaseSync(join(root, "infrastructure.sqlite")),
	);
	const witness = new JetStreamGenerationWitness(supervisor);
	witness.initialize(journal.status().authority);
	const domain: LocalJetStreamGeneration = new LocalJetStreamGeneration(
		lab,
		root,
		witness,
		(intent, _fence, read) => jobs.reconcile(domain, intent, read),
		(intent, _fence, reference) => jobs.verify(domain, intent, reference),
	);
	cleanup.defer(() => domain.close());
	await domain.start();
	const bootstrap = await domain.connection("nats-a", "admin-setup");
	try {
		const admin = await eventually(() => jetstreamManager(bootstrap));
		for (const generation of ["BLUE", "GREEN"]) {
			await eventually(() => domain.provision(admin, journal, generation));
		}
	} finally {
		await bootstrap.close();
	}

	const owner = new GenerationCutover(journal, domain);
	await owner.activate({
		from: null,
		to: "BLUE",
		expectedRevision: journal.status().revision,
	});
	const blue = domain.route("BLUE"),
		green = domain.route("GREEN");
	const port = domain.ports.get("nats-a");
	assert.ok(port);
	using ackProxy = await FaultProxy.start(`nats://${port}`);
	using writeProxy = await FaultProxy.start(`nats://${port}`);
	using adminProxy = await FaultProxy.start(`nats://${port}`);
	const oldReader = await domain.connection(
		"nats-a",
		"worker-BLUE",
		ackProxy.url,
	);
	cleanup.defer(() => oldReader.close());
	const oldWriter = await domain.connection(
		"nats-a",
		"worker-BLUE",
		writeProxy.url,
	);
	cleanup.defer(() => oldWriter.close());
	const oldAdmin = await domain.connection(
		"nats-a",
		"admin-BLUE",
		adminProxy.url,
	);
	cleanup.defer(() => oldAdmin.close());
	const privileged = await jetstreamManager(oldAdmin);
	const publish = jetstream(oldWriter);
	for (const [index, id] of outbox.entries()) jobs.issue("BLUE", index + 1, id);
	const send = async (id: string, seq: number) => {
		const result = await publish.publish(blue.subject, frame(id), {
			expect: { streamName: blue.name, lastSequence: seq - 1 },
			retries: 1,
		});
		assert.equal(result.seq, seq);
		jobs.confirm("BLUE", seq);
	};
	await send("held", 1);
	const source = await jetstream(oldReader).consumers.get(
		blue.name,
		blue.durable,
	);
	const held = await source.next({ expires: 2000 });
	assert.ok(held && Buffer.from(held.data).equals(frame("held")));
	const effectsAcrossGenerations: number[] = [];
	const doneIds: string[] = [];
	const oldManaged = domain.broker("nats-a", "BLUE");
	await oldManaged.connect();
	cleanup.defer(() => oldManaged.close());
	const oldRelease = Promise.withResolvers<void>();
	const newRelease = Promise.withResolvers<void>();
	let oldEntered = false,
		oldReturned = false,
		newEntered = false;
	const oldProbe = new GenerationDeliveryProbe();
	const staleSettlements = oldProbe.settlementFailures;
	const predecessor = new Flume({
		namespace,
		broker: oldManaged,
		codec,
		clock,
		probe: oldProbe,
	});
	predecessor.on(blue.member, {
		async handle(event) {
			assert.equal(event.payload, "done");
			doneIds.push(event.id);
			effectsAcrossGenerations.push(jobs.complete("BLUE", event.id, "done"));
			oldEntered = true;
			await oldRelease.promise;
			oldReturned = true;
		},
	});
	cleanup.defer(() => predecessor.stop());
	cleanup.defer(() => oldRelease.resolve());
	await predecessor.start();
	await send("done", 2);
	await eventually(async () => assert.equal(oldEntered, true));
	assert.deepEqual(effectsAcrossGenerations, [1]);
	const original = await privileged.streams.getMessage(blue.name, { seq: 2 });
	assert.ok(original && Envelope.parse(original.data).id.key() === doneIds[0]);
	for (const [index, job] of outbox.slice(2, -1).entries())
		await send(job, index + 3);
	for (const row of db.prepare("SELECT generation,job FROM receipts").all())
		backup
			.prepare("INSERT INTO receipts VALUES(?,?)")
			.run(row.generation, row.job);
	const replayBytes = frame("done");
	const replays = [1, 2].map((seq) =>
		replayRecord(
			blue.replay.stream.name,
			blue.replay.durable,
			String(seq),
			String(seq).repeat(64),
			replayBytes,
		),
	);
	const nativeReplay = jetstream(oldAdmin);
	const replayReader = await nativeReplay.consumers.get(
		blue.replay.stream.name,
		blue.replay.durable,
	);
	for (const [index, row] of replays.entries()) {
		const metadata = headers();
		metadata.set("Flume-Replay-Id", row.replayId);
		const receipt = await nativeReplay.publish(
			blue.replay.subject,
			replayBytes,
			{
				headers: metadata,
				expect: { streamName: blue.replay.stream.name, lastSequence: index },
			},
		);
		assert.equal(receipt.seq, index + 1);
		jobs.replayReceipts.accepted(row);
		if (index === 0) {
			const delivered = await replayReader.next({ expires: 2000 });
			assert.equal(delivered?.seq, receipt.seq);
		}
	}
	const caught = Promise.all([
		ackProxy.stallOn(`$JS.ACK.${blue.name}.${blue.durable}`),
		writeProxy.stallOn("buffered-unknown"),
		adminProxy.stallOn(`$JS.API.STREAM.PURGE.${green.name}`),
	]);
	const oldCalls = Promise.allSettled([
		held.ackAck({ timeout: 10000 }),
		publish.publish(blue.subject, frame("buffered-unknown"), {
			timeout: 10000,
		}),
		privileged.streams.purge(green.name),
	]);
	await Promise.race([
		caught,
		new Promise<never>((_, reject) => {
			const timer = setTimeout(
				() => reject(new Error("old requests never reached fault proxy")),
				3000,
			);
			timer.unref();
		}),
	]);
	const change = {
		from: "BLUE",
		to: "GREEN",
		expectedRevision: journal.status().revision,
	};
	const cut = performance.now();
	db.prepare("DELETE FROM receipts WHERE job=?").run("done");
	await assert.rejects(owner.activate(change), /coverage unknown/);
	const interruptedRequest = journal.status().pending;
	assert.ok(interruptedRequest);
	const reservedChange: GenerationIntent = JSON.parse(
		interruptedRequest.intent,
	);
	assert.equal(
		await domain.reserve(reservedChange, "interrupted-controller"),
		"reserved",
	);
	assert.equal(
		await domain.reserve(reservedChange, "recovery-controller"),
		"reserved",
	);
	await assert.rejects(
		domain.commit(reservedChange, "interrupted-controller"),
		/stale deployment witness/,
	);
	assert.match(
		String(
			db.prepare("SELECT body FROM reports ORDER BY id DESC LIMIT 1").get()
				?.body,
		),
		/expired effect/,
	);
	await assert.rejects(
		owner.activate({ ...change, to: "RED" }),
		/operation is pending/,
	);
	for (const row of backup.prepare("SELECT generation,job FROM receipts").all())
		db.prepare("INSERT INTO receipts VALUES (?,?)").run(
			row.generation,
			row.job,
		);
	for (const [index, replay] of replays.entries()) {
		await assert.rejects(owner.activate(change), /coverage gap/);
		const reference = db
			.prepare("SELECT id FROM reports ORDER BY id DESC LIMIT 1")
			.get();
		assert.ok(reference);
		const gap = jobs.read(String(reference.id));
		assert.deepEqual(gap.replay.source, {
			records: replays,
			pending: 1,
			unread: 1,
		});
		assert.equal(
			gap.detail,
			`unaccounted replay ${JSON.stringify(replays.slice(index))}`,
		);
		assert.ok(
			jobs.hasReplayEffect(replay),
			"original effect must already be committed",
		);
		jobs.replayReceipts.account(replay);
	}
	await killPartiallyAdmittedController({
		root,
		project: lab.project,
		endpoint: lab.endpoint,
		password: lab.password,
		change,
		blue: domain.snapshot("BLUE"),
		green: domain.snapshot("GREEN"),
	});
	for (const node of ["nats-b", "nats-c"] as const)
		await domain.assertDenied(node, "worker-GREEN");
	const partialProducer = domain.broker("nats-a", "GREEN");
	cleanup.defer(() => partialProducer.close());
	await partialProducer.connect();
	const producer = new Flume({
		namespace,
		broker: partialProducer,
		codec,
		clock,
		probe: new LoggingProbe(),
	});
	for (const [seq, job] of [
		[partialSeq, "successor-only"],
		[lastSeq, "done"],
	] as const) {
		jobs.issue("GREEN", seq, job);
		await producer.emit("jobs", job, { id: job });
		jobs.confirm("GREEN", seq);
	}
	const reopened = new GenerationCutover(
		DeploymentJournal.open(journalPath, "jobs"),
		domain,
	);
	const foreign = new GenerationCutover(
		DeploymentJournal.create(join(root, "foreign"), "jobs"),
		domain,
	);
	await assert.rejects(
		foreign.activate({ from: null, to: "RED", expectedRevision: 0 }),
		/infrastructure authority/,
	);
	const freshBody = Buffer.from(frame("successor-only")).toString("base64");
	const differentPayload = new Envelope({
		id: Envelope.parse(frame("successor-only")).id,
		dispatchedAt: clock.now(),
		payload: codec.encode("different work"),
	}).toBytes();
	const outboxBody = db.prepare(
		"UPDATE outbox SET body=? WHERE generation='GREEN' AND seq=? AND body=?",
	);
	assert.equal(
		outboxBody.run(
			Buffer.from(differentPayload).toString("base64"),
			partialSeq,
			freshBody,
		).changes,
		1,
	);
	await assert.rejects(reopened.activate(change), /coverage unknown/);
	await eventually(async () =>
		assert.equal(partialProducer.lifetime.state.status, "terminal"),
	);
	for (const node of domain.endpoints)
		await domain.assertDenied(node, "worker-GREEN");
	assert.match(
		String(
			db.prepare("SELECT body FROM reports ORDER BY id DESC LIMIT 1").get()
				?.body,
		),
		new RegExp(`admitted successor body at ${partialSeq}`),
	);
	assert.equal(
		outboxBody.run(
			freshBody,
			partialSeq,
			Buffer.from(differentPayload).toString("base64"),
		).changes,
		1,
	);
	await domain.persist("nats-b", "GREEN", ["BLUE"]);
	await assert.rejects(reopened.activate(change), /restart configuration/);
	await domain.reload("nats-b", "GREEN", ["BLUE"]);
	await eventually(async () => {
		const c = await domain.connection("nats-b", "worker-BLUE");
		await c.close();
	});
	await assert.rejects(reopened.activate(change), /old principal accepted/);
	await domain.reload("nats-b", "GREEN", []);
	const successorReplay = replayRecord(
		green.replay.stream.name,
		green.replay.durable,
		"1",
		replays[0].replayId,
		replayBytes,
	);
	const publishReplay = await domain.connection("nats-c", "admin-GREEN");
	try {
		const metadata = headers();
		metadata.set("Flume-Replay-Id", successorReplay.replayId);
		const ack = await jetstream(publishReplay).publish(
			green.replay.subject,
			replayBytes,
			{
				headers: metadata,
				expect: { streamName: green.replay.stream.name, lastSequence: 0 },
			},
		);
		assert.equal(ack.seq, 1);
		jobs.replayReceipts.accepted(successorReplay);
	} finally {
		await publishReplay.close();
	}
	await assert.rejects(reopened.activate(change), /coverage gap/);
	const latest = db
		.prepare("SELECT id FROM reports ORDER BY id DESC LIMIT 1")
		.get();
	assert.ok(latest);
	const replayGap = jobs.read(String(latest.id));
	assert.deepEqual(replayGap.replay.successor, {
		records: [successorReplay],
		pending: 0,
		unread: 1,
	});
	assert.equal(
		replayGap.detail,
		`unaccounted replay ${JSON.stringify([successorReplay])}`,
	);
	assert.ok(jobs.hasReplayEffect(successorReplay));
	jobs.replayReceipts.account(successorReplay);
	const settleReplay = await domain.connection("nats-c", "admin-GREEN");
	try {
		const consumer = await jetstream(settleReplay).consumers.get(
			green.replay.stream.name,
			green.replay.durable,
		);
		const entry = await consumer.next({ expires: 3000 });
		assert.ok(
			entry && entry.seq === 1 && Buffer.from(entry.data).equals(replayBytes),
		);
		assert.ok(await entry.ackAck());
	} finally {
		await settleReplay.close();
	}
	const accepted = await reopened.activate(change);
	const coverage = jobs.read(accepted.report);
	assert.deepEqual(
		coverage.successor.map((row) => row.job),
		[...migrated, "successor-only", "done"],
	);
	assert.deepEqual(
		coverage.source.map((row) => row.job),
		outbox.slice(0, -1),
	);
	assert.ok(coverage.pending >= 2 && coverage.unread >= 1);
	assert.equal(coverage.pending + coverage.unread, outbox.length - 1);

	const adminConnection = await domain.connection("nats-c", "admin-GREEN");
	cleanup.defer(() => adminConnection.close());
	const inspect = await jetstreamManager(adminConnection);
	const successor = await domain.connection("nats-c", "worker-GREEN");
	cleanup.defer(() => successor.close());
	const worker = await jetstream(successor).consumers.get(
		green.name,
		green.durable,
	);
	const limited = await jetstreamManager(successor);
	await assert.rejects(
		limited.streams.purge(green.name, { seq: 1 }),
		/permissions/i,
	);
	const first = await worker.next({ expires: 3000 });
	assert.ok(
		first &&
			first.seq === held.seq &&
			Envelope.parse(first.data).id.value === "held",
	);
	for (const proxy of [ackProxy, writeProxy, adminProxy]) proxy.resume();
	const previous = await oldCalls;
	assert.ok(
		previous.every(
			(result) => result.status === "rejected" || result.value === false,
		),
	);
	assert.equal(
		(await inspect.consumers.info(green.name, green.durable)).num_ack_pending,
		1,
	);
	assert.equal(
		(await inspect.streams.info(green.name)).state.messages,
		lastSeq,
	);
	assert.equal(
		(await inspect.streams.info(blue.name)).state.messages,
		outbox.length - 1,
	);
	first.nak();
	await successor.flush();
	const broker = domain.broker("nats-c", "GREEN");
	await broker.connect();
	cleanup.defer(() => broker.close());
	const nextProbe = new GenerationDeliveryProbe();
	const flume = new Flume({
		namespace,
		broker,
		codec,
		clock,
		probe: nextProbe,
	});
	const attempts: string[] = [],
		changes: number[] = [],
		deliveryCounts: number[] = [];
	flume.on(green.member, {
		async handle(event) {
			assert.equal(typeof event.payload, "string");
			const job = String(event.payload);
			if (job === "overlap") {
				attempts.push(event.id);
				deliveryCounts.push(event.deliveryCount);
				if (event.deliveryCount === 1) {
					newEntered = true;
					await newRelease.promise;
				}
			}
			const inserted = jobs.complete("GREEN", event.id, job);
			if (job === "done") {
				effectsAcrossGenerations.push(inserted);
				doneIds.push(event.id);
			}
			if (job === "overlap") {
				changes.push(inserted);
				if (event.deliveryCount === 1)
					throw new Error("simulated failure after durable effect commit");
			}
		},
	});
	cleanup.defer(() => flume.stop());
	cleanup.defer(() => newRelease.resolve());
	await flume.start();
	await eventually(async () => assert.equal(newEntered, true));
	assert.equal(oldReturned, false);
	assert.equal(staleSettlements.length, 0);
	const reused = await inspect.streams.getMessage(green.name, { seq: 2 });
	assert.ok(reused && Envelope.parse(reused.data).id.key() === attempts[0]);
	assert.notEqual(attempts[0], doneIds[0]);
	const effect = db.prepare("SELECT generation FROM effects WHERE id=?");
	assert.equal(effect.get(doneIds[0])?.generation, "BLUE");
	assert.equal(effect.get(attempts[0])?.generation, undefined);
	const cursor = () => inspect.consumers.info(green.name, green.durable);
	const before = await cursor();
	assert.ok(
		before.num_ack_pending >= 1 &&
			before.delivered.stream_seq >= 2 &&
			before.ack_floor.stream_seq < 2,
	);
	oldRelease.resolve();
	await eventually(async () => assert.deepEqual(staleSettlements, ["2"]));
	assert.equal(oldReturned, true);
	assert.equal(changes.length, 0);
	const after = await cursor();
	assert.equal(after.ack_floor.stream_seq, before.ack_floor.stream_seq);
	assert.equal(after.ack_floor.consumer_seq, before.ack_floor.consumer_seq);
	assert.equal(
		after.num_ack_pending - before.num_ack_pending,
		after.delivered.stream_seq - before.delivered.stream_seq,
	);
	assert.ok(after.num_ack_pending >= 1);
	newRelease.resolve();
	await eventually(async () => {
		const info = await cursor();
		assert.equal(info.ack_floor.stream_seq, lastSeq);
		assert.equal(info.num_ack_pending, 0);
	});
	assert.deepEqual(deliveryCounts, [1, 2]);
	const nativeRetry = nextProbe.deliveries.filter(
		(observed) => observed.seq === "2",
	);
	assert.deepEqual(nativeRetry, [
		{ seq: "2", deliveryCount: 1, outcome: "failed" },
		{ seq: "2", deliveryCount: 2, outcome: "processed" },
	]);
	assert.equal(effect.get(attempts[0])?.generation, "GREEN");
	const cutThroughSettlementMs = Math.round(performance.now() - cut);
	assert.ok(
		cutThroughSettlementMs <= 300_000,
		"local operator failover exceeded five minutes",
	);
	assert.deepEqual(effectsAcrossGenerations, [1, 0]);
	assert.equal(doneIds.length, 2);
	assert.equal(doneIds[0], doneIds[1]);
	assert.equal(attempts.length, 2);
	assert.equal(attempts[0], attempts[1]);
	assert.deepEqual(changes, [1, 0]);
	assert.deepEqual(
		db
			.prepare("SELECT job FROM effects ORDER BY job")
			.all()
			.map((row) => row.job),
		[...outbox, "successor-only"].sort(),
	);
	await flume.stop();
	await reopened.verifyRetired("BLUE", "GREEN");
	await inspect.streams.purge(blue.name, { seq: 2 });
	await assert.rejects(
		reopened.verifyRetired("BLUE", "GREEN"),
		/coverage gap at BLUE sequence 1/,
	);
	const saved = journal.receipt("generation.activate", "GREEN");
	assert.ok(saved);
	const { intent, fence } = JSON.parse(saved);
	assert.equal(
		(
			await domain.reconcile(
				intent,
				fence,
				journal.settlementEvidenceReads().budget(),
			)
		).status,
		"gap",
	);
	console.log(
		"JetStream cutover",
		JSON.stringify({
			oldConfirmed: coverage.source.length,
			cutoverReplay: coverage.replay,
			oldRequestsHeld: previous.length,
			unknownRecoveredFromOutbox: 1,
			readyEndpoints: domain.endpoints.length,
			migrated: migrated.length,
			retainedSuccessor: 2,
			controllerExit: "SIGKILL",
			openEndpointsAfterExit: 1,
			crossGenerationEffectInserts: effectsAcrossGenerations,
			duplicateHandlerCalls: attempts.length,
			duplicateEffectInserts: changes,
			confirmedSourceLoss: "gap",
			lossObjective:
				"zero confirmed loss after one server failure with a retained quorum",
			effects: outbox.length + 1,
			overlapSequence: 2,
			staleSettlements,
			nativeRetry,
			pendingBeforeOldReturn: before.num_ack_pending,
			pendingAfterOldReturn: after.num_ack_pending,
			lateOldReturn: oldReturned,
			cutThroughSettlementMs,
		}),
	);
	await broadcastSuccession(domain, root);
}

void run().catch(reportFailure);
