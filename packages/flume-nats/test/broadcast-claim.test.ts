import { expect, it } from "bun:test";
import { ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import {
	DeliveryAdmission,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import {
	DiscardPolicy,
	jetstream,
	jetstreamManager,
	RetentionPolicy,
	StorageType,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import {
	addressFor,
	NatsStreamsBroker,
	natsClaimAddress,
	natsMemberWitnessAddress,
} from "../src";
import { provisionNatsClaim } from "../src/nats-broadcast-grant";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import { RegisteredFixture } from "./support/registered-topology";

it("a single-record DiscardNew stream admits one conditional claimant and retains it against an ordinary second write", async () => {
	await using owner = await NatsHarness.start();
	const id = crypto.randomUUID(),
		name = `claim_${id}`,
		subject = `fixture.claim.${id}`;
	await owner.jsm.streams.add({
		name,
		subjects: [subject],
		num_replicas: 1,
		storage: StorageType.File,
		retention: RetentionPolicy.Limits,
		discard: DiscardPolicy.New,
		max_bytes: 1024,
		max_msgs: 1,
		max_msg_size: 768,
		max_age: 0,
		deny_delete: true,
		deny_purge: true,
	});
	await using second = await connect({ servers: NATS_URL });
	try {
		const opts = {
			expect: { streamName: name, lastSubjectSequence: 0 },
			retries: 1,
		};
		const clients = [owner.js, jetstream(second)];
		const result = await Promise.allSettled(
			clients.map((js, i) => js.publish(subject, `holder-${i}`, opts)),
		);
		expect(result.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		const winner = result.findIndex((r) => r.status === "fulfilled");
		await expect(
			clients[1 - winner].publish(subject, "unconditional"),
		).rejects.toThrow();
		await expect(owner.jsm.streams.purge(name)).rejects.toThrow();
		const held = await owner.jsm.streams.getMessage(name, { seq: 1 });
		expect(held?.string()).toBe(`holder-${winner}`);
		expect((await owner.jsm.streams.info(name)).state).toMatchObject({
			first_seq: 1,
			last_seq: 1,
			messages: 1,
		});
	} finally {
		await owner.jsm.streams.delete(name);
	}
});

it("admits one of two processes with an identical grant, retains the winner across native reconnect and fences a fresh process after it exits", async () => {
	await using owner = await NatsHarness.start("tck-admin");
	const generation = uniqueTopic();
	const topics = [
		{
			name: "cache",
			subscriptions: [
				{
					name: "copy",
					delivery: "broadcast" as const,
					instanceId: "east",
					startFrom: "beginning" as const,
				},
			],
		},
	];
	const manifest = new TopologyManifest({ generation, topics });
	const fixture = new RegisteredFixture(owner.jsm, manifest);
	await fixture.routes();
	const member = manifest.topics[0].subscriptions[0];
	await fixture.enroll(member, "tck-runtime");
	const [grant] = fixture.grants;
	const proxy = await owner.proxy();
	const input = {
		generation,
		topics,
		registration: {
			authority: fixture.authority,
			streams: fixture.streams,
			consumers: fixture.consumers,
		},
		profile: fixture.options,
		grant,
		servers: proxy.url,
	};
	const children: ChildProcess[] = [];
	const start = () => {
		const child = fork(join(__dirname, "support", "broadcast-holder.ts"), [], {
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		});
		children.push(child);
		const messages: unknown[] = [];
		child.on("message", (msg) => messages.push(msg));
		child.send(input);
		return { child, messages };
	};
	try {
		const contenders = [start(), start()];
		await waitFor(() => contenders.every((c) => c.messages.length > 0));
		expect(contenders.map((c) => c.messages[0]).sort()).toEqual([
			"bound",
			"refused",
		]);
		const winner = contenders.find((c) => c.messages[0] === "bound");
		if (!winner) throw new Error("expected original holder");
		const { subject } = addressFor(member.topic, generation);
		await owner.js.publish(subject, "one");
		await waitFor(() =>
			winner.messages.some(
				(msg) =>
					msg &&
					typeof msg === "object" &&
					"delivered" in msg &&
					msg.delivered === "1",
			),
		);
		proxy.sever();
		await waitFor(() => winner.messages.includes("reconnected"));
		await owner.js.publish(subject, "two");
		await waitFor(() =>
			winner.messages.some(
				(msg) =>
					msg &&
					typeof msg === "object" &&
					"delivered" in msg &&
					msg.delivered === "2",
			),
		);
		const receipt = fixture.topology().consumerReceipt(member);
		expect(
			(await owner.jsm.consumers.info(receipt.stream.stream, receipt.durable))
				.ack_floor.stream_seq,
		).toBe(2);
		const exited = once(winner.child, "exit");
		winner.child.kill("SIGKILL");
		await exited;
		const restart = start();
		await waitFor(() => restart.messages.length > 0);
		expect(restart.messages).toEqual(["refused"]);
		expect(
			(await owner.jsm.streams.info(grant.claim.stream)).state,
		).toMatchObject({ messages: 1, first_seq: 1, last_seq: 1 });
	} finally {
		await Promise.all(
			children.map(async (c) => {
				if (c.exitCode === null && c.signalCode === null) {
					const exited = once(c, "exit");
					c.kill("SIGKILL");
					await exited;
				}
			}),
		);
	}
});

it("keeps a single-use broadcast grant unspent when local delivery admission is full", async () => {
	await using owner = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const sub = new Subscription({
		topic: new Topic("copies"),
		name: "copy",
		delivery: DeliveryMode.Broadcast,
		instanceId: "east",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 5 }),
	});
	await owner.provision({ subscriptions: [sub] });
	const [grant] = owner.grants;
	const admission = new DeliveryAdmission();
	const limits = {
		slots: 1,
		leaseMs: 30000,
		handlerTimeoutMs: 10000,
		settlementTimeoutMs: 5000,
		frameBytes: 65536,
	};
	const occupied = Array.from({ length: 256 }, (_, index) =>
		admission.bind(String(index), limits),
	);
	const broker = await owner.startBroker({}, undefined, { admission });
	try {
		await expect(broker.consume(sub, async () => {})).rejects.toMatchObject({
			reason: "capacity",
		});
		expect(
			(await owner.jsm.streams.info(grant.claim.stream)).state.messages,
		).toBe(0);
	} finally {
		for (const binding of occupied) binding.close();
	}
	const running = await broker.consume(sub, async () => {});
	try {
		expect(
			(await owner.jsm.streams.info(grant.claim.stream)).state.messages,
		).toBe(1);
	} finally {
		await running.stop();
	}
});

it("withholds every pull after an ambiguous claim and refuses a second copy of the same grant", async () => {
	const generation = uniqueTopic();
	await using owner = await NatsHarness.start("shared", { generation });
	const topic = new Topic("copies");
	const sub = new Subscription({
		topic,
		name: "copy",
		delivery: DeliveryMode.Broadcast,
		instanceId: "east",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 5 }),
	});
	const topology = await owner.provision({ subscriptions: [sub] });
	const [grant] = owner.grants;
	const proxy = await owner.proxy();
	const first = await owner.startBroker({ servers: proxy.url }, undefined, {
		transport: { settlement: { timeoutMs: 250 } },
	});
	const second = await owner.startBroker();
	const rejected = await owner.startBroker({}, undefined, {
		broadcastGrants: [],
	});
	await expect(rejected.consume(sub, async () => {})).rejects.toMatchObject({
		reason: "refused",
	});
	const retained = () => owner.jsm.streams.info(grant.claim.stream);
	expect((await retained()).state.messages).toBe(0);
	await second.publish(topic, Uint8Array.of(3));
	const held = proxy.dropRepliesAfter(
		`PUB ${natsClaimAddress(grant).subject} `,
	);
	const attempted = first
		.consume(sub, async () => {
			throw new Error("unexpected delivery");
		})
		.then(
			() => undefined,
			(err: unknown) => err,
		);
	try {
		await Promise.race([
			held,
			attempted.then((e) => {
				throw e ?? new Error("unexpected successful claim");
			}),
		]);
		await waitFor(async () => (await retained()).state.messages === 1);
		await expect(second.consume(sub, async () => {})).rejects.toMatchObject({
			reason: "refused",
		});
		expect(await attempted).toBeInstanceOf(Error);
		const ci = await topology.inspectConsumer(
			owner.jsm,
			topology.manifest.requireSubscription(sub),
		);
		expect(ci.delivered.stream_seq).toBe(0);
		expect(ci.num_pending).toBe(1);
	} finally {
		proxy.resume();
	}
});

it("verifies the authenticated claimant and denies its credential the sibling claim, pull and administration", async () => {
	await using owner = await NatsHarness.start("tck-admin");
	const manifest = new TopologyManifest({
		generation: "claim-acl",
		topics: [
			{
				name: "copies",
				subscriptions: ["east", "west"].map((instanceId) => ({
					name: "copy",
					delivery: "broadcast",
					instanceId,
				})),
			},
		],
	});
	const fixture = new RegisteredFixture(
		owner.jsm,
		manifest,
		{},
		"claim-authority",
	);
	await fixture.routes();
	const [east, west] = manifest.topics[0].subscriptions;
	await fixture.enroll(east);
	await fixture.enroll(west);
	const topology = fixture.topology();
	const issue = (m: typeof east) =>
		provisionNatsClaim(owner.jsm, topology, m, {
			authority: fixture.authority,
			generation: manifest.generation,
			member: m.parking.key(),
			issuanceId: `issuance-${m.instanceId}`,
			principal: `claim-${m.instanceId}`,
		});
	const a = await issue(east),
		b = await issue(west);
	const nats = {
		servers: NATS_URL,
		user: a.principal,
		pass: "test",
		inboxPrefix: "_INBOX.east",
	};
	await using raw = await connect(nats);
	const limited = await jetstreamManager(raw, { timeout: 300 });
	const js = jetstream(raw, { timeout: 300 });
	await expect(
		js.publish(natsClaimAddress(b).subject, "not authorized"),
	).rejects.toThrow();
	await expect(limited.streams.delete(a.claim.stream)).rejects.toThrow();
	const westNative = topology.consumerReceipt(west);
	await expect(
		raw.request(
			`$JS.API.CONSUMER.MSG.NEXT.${westNative.stream.stream}.${westNative.durable}`,
			'{"batch":1,"no_wait":true}',
			{ timeout: 300 },
		),
	).rejects.toThrow();
	expect((await owner.jsm.streams.info(b.claim.stream)).state.messages).toBe(0);
	const broker = new NatsStreamsBroker({
		topology,
		nats,
		broadcastGrants: [a],
	});
	await broker.connect();
	try {
		const got = Promise.withResolvers<string>();
		await broker.consume(
			new Subscription({
				...east,
				retry: new RetryPolicy({ maxAttempts: east.maxAttempts }),
				handler: { async handle() {} },
			}),
			async (msg) => {
				await msg.ack();
				got.resolve(msg.id);
			},
		);
		await owner.js.publish(
			addressFor(east.topic, manifest.generation).subject,
			"actual",
		);
		expect(await got.promise).toBe("1");
		expect((await owner.jsm.streams.info(a.claim.stream)).state.messages).toBe(
			1,
		);
		expect((await topology.inspectConsumer(owner.jsm, west)).num_pending).toBe(
			1,
		);
	} finally {
		await broker.close();
	}
});

it("reuses a confirmed marker only on the original handle's managed replacement and refuses a missing or replaced marker", async () => {
	const generation = uniqueTopic();
	await using owner = await NatsHarness.start("shared", { generation });
	const sub = new Subscription({
		name: "member",
		topic: new Topic("events"),
		instanceId: "east",
		delivery: DeliveryMode.Broadcast,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		handler: { async handle() {} },
	});
	const topology = await owner.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const [grant] = owner.grants;
	const proxy = await owner.proxy();
	const broker = await owner.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ managedReplacement: { initialMs: 300 } },
	);
	const seen: number[] = [];
	const handle = await broker.consume(sub, async (msg) => {
		await msg.ack();
		seen.push(Number(msg.id));
	});
	await broker.publish(sub.topic, Uint8Array.of(1));
	await waitFor(() => seen.length === 1);
	proxy.sever();
	await waitFor(() => owner.probe.reconnectedCount === 1);
	await broker.publish(sub.topic, Uint8Array.of(2));
	await waitFor(() => seen.length === 2);
	expect(seen).toEqual([1, 2]);
	await expect(broker.consume(sub, async () => {})).rejects.toMatchObject({
		reason: "refused",
	});
	const before = await owner.jsm.streams.info(grant.claim.stream);
	proxy.refuseNew();
	proxy.sever();
	await owner.jsm.streams.delete(grant.claim.stream);
	await expect(
		provisionNatsClaim(owner.jsm, topology, member, grant),
	).rejects.toMatchObject({ code: 10059 });
	await expect(
		owner.jsm.streams.info(grant.claim.stream),
	).rejects.toMatchObject({ code: 10059 });
	await owner.jsm.streams.add(before.config);
	proxy.acceptNew();
	const terminal = await handle.lifetime.terminal;
	expect(terminal).toMatchObject({ scope: "subscription", reason: "refused" });
	expect(
		(await owner.jsm.streams.info(grant.claim.stream)).state.messages,
	).toBe(0);
});

it("atomically advances only one eligible successor from the stored predecessor and refuses a stale or foreign issuance", async () => {
	await using owner = await NatsHarness.start("tck-admin");
	const generation = uniqueTopic();
	const manifest = new TopologyManifest({
		generation,
		topics: [
			{
				name: "events",
				subscriptions: [
					{ name: "copy", delivery: "broadcast", instanceId: "east" },
				],
			},
		],
	});
	const fixture = new RegisteredFixture(owner.jsm, manifest);
	await fixture.routes();
	const member = manifest.topics[0].subscriptions[0];
	await fixture.enroll(member);
	const topology = fixture.topology();
	const grant = (principal: string) => ({
		authority: fixture.authority,
		generation,
		member: member.parking.key(),
		issuanceId: crypto.randomUUID(),
		principal,
	});
	const first = await provisionNatsClaim(
		owner.jsm,
		topology,
		member,
		grant("tck-runtime"),
	);
	// A partial saved handoff must fail at decoding even if the deployment
	// supplies otherwise valid enrollment metadata and a valid predecessor.
	const next = grant("incomplete");
	const incomplete = [
		[{ ...next, witness: first.witness }, "claim.receipt"],
		[{ ...next, claim: null }, "claim.receipt"],
		[{ ...first, witness: null }, "witness.receipt"],
	] as const;
	for (const [saved, field] of incomplete)
		await expect(
			provisionNatsClaim(owner.jsm, topology, member, saved, first),
		).rejects.toMatchObject({
			name: "TopologyMismatchError",
			field: `nats.topology.${field}`,
		});
	expect(
		(await owner.jsm.streams.info(first.witness.stream)).state.last_seq,
	).toBe(2);
	const contenders = [grant("second"), grant("third")];
	await expect(
		provisionNatsClaim(owner.jsm, topology, member, contenders[0]),
	).rejects.toThrow();
	const result = await Promise.allSettled(
		contenders.map((request) =>
			provisionNatsClaim(owner.jsm, topology, member, request, first),
		),
	);
	expect(result.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
	const winner = result.find((r) => r.status === "fulfilled")?.value;
	if (!winner) throw new Error("expected single successor");
	expect(winner.witness).toEqual({ ...first.witness, sequence: 2 });
	await expect(
		provisionNatsClaim(owner.jsm, topology, member, grant("fourth"), first),
	).rejects.toThrow();
	await expect(
		provisionNatsClaim(
			owner.jsm,
			topology,
			member,
			{ ...grant("fourth"), authority: crypto.randomUUID() },
			winner,
		),
	).rejects.toThrow();
	await expect(
		provisionNatsClaim(
			owner.jsm,
			topology,
			member,
			grant("tck-runtime"),
			winner,
		),
	).rejects.toThrow();
	const issued = contenders.find((c) => c.principal === winner.principal);
	if (!issued) throw new Error("missing original request");
	expect(
		await provisionNatsClaim(owner.jsm, topology, member, issued, first),
	).toEqual(winner);
	await expect(
		provisionNatsClaim(owner.jsm, topology, member, first),
	).rejects.toThrow();
	expect(
		(await owner.jsm.streams.info(first.witness.stream)).state,
	).toMatchObject({ messages: 4, first_seq: 1, last_seq: 4 });
	const stale = new NatsStreamsBroker({
		topology,
		nats: {
			servers: NATS_URL,
			user: first.principal,
			pass: "test",
			inboxPrefix: "_INBOX.tck",
		},
		broadcastGrants: [first],
	});
	await stale.connect();
	try {
		const subscription = new Subscription({
			...member,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		});
		await expect(
			stale.consume(subscription, async () => {}),
		).rejects.toMatchObject({
			name: "TopologyMismatchError",
			field: "nats.topology.witness.current",
		});
		expect(
			(await owner.jsm.streams.info(first.claim.stream)).state.messages,
		).toBe(0);
	} finally {
		await stale.close();
	}
	await owner.jsm.streams.delete(winner.claim.stream);
	await expect(
		provisionNatsClaim(owner.jsm, topology, member, issued, first),
	).rejects.toMatchObject({ code: 10059 });
	await expect(
		owner.jsm.streams.info(winner.claim.stream),
	).rejects.toMatchObject({ code: 10059 });
	await owner.jsm.streams.delete(first.witness.stream);
	await expect(
		provisionNatsClaim(owner.jsm, topology, member, grant("later"), winner),
	).rejects.toThrow();
	await expect(
		owner.jsm.streams.info(first.witness.stream),
	).rejects.toMatchObject({ code: 10059 });
});

it("reconciles a lost native issuance reply from the committed member record before releasing a claim", async () => {
	await using owner = await NatsHarness.start("tck-admin");
	const manifest = new TopologyManifest({
		generation: uniqueTopic(),
		topics: [
			{
				name: "jobs",
				subscriptions: [
					{ name: "copy", delivery: "broadcast", instanceId: "east" },
				],
			},
		],
	});
	const member = manifest.topics[0].subscriptions[0];
	const fixture = new RegisteredFixture(owner.jsm, manifest);
	await fixture.routes();
	await fixture.enroll(member);
	const topology = fixture.topology();
	const grant = {
		authority: fixture.authority,
		generation: manifest.generation,
		member: member.parking.key(),
		issuanceId: crypto.randomUUID(),
		principal: "tck-runtime",
	};
	const address = natsMemberWitnessAddress(manifest.generation, member);
	const proxy = await owner.proxy();
	await using admin = await connect({
		servers: proxy.url,
		user: "tck-admin",
		pass: "test",
		reconnect: false,
	});
	const manager = await jetstreamManager(admin, { timeout: 300 });
	const lost = proxy.dropRepliesAfter(`PUB ${address.subject} `);
	const attempt = provisionNatsClaim(manager, topology, member, grant).then(
		() => {
			throw new Error("unexpected confirmed issuance");
		},
		(cause) => cause,
	);
	try {
		await Promise.race([
			lost,
			attempt.then((error) => {
				throw error;
			}),
		]);
		await waitFor(
			async () =>
				(await owner.jsm.streams.info(address.stream.name)).state.last_seq ===
				1,
		);
		expect(await attempt).toBeInstanceOf(Error);
		await expect(
			owner.jsm.streams.info(natsClaimAddress(grant).stream.name),
		).rejects.toMatchObject({ code: 10059 });
	} finally {
		proxy.resume();
	}
	const recovered = await provisionNatsClaim(
		owner.jsm,
		topology,
		member,
		grant,
	);
	expect(recovered.witness.sequence).toBe(1);
	expect(
		(await owner.jsm.streams.info(address.stream.name)).state.messages,
	).toBe(2);
	expect(
		(await owner.jsm.streams.info(recovered.claim.stream)).state.last_seq,
	).toBe(0);
});
