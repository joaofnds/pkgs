import { expect, it } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DeliveryAdmission, Subscription } from "@joaofnds/flume";
import { uniqueTopic, waitFor, waitForResult } from "@joaofnds/flume-tck";
import { connect } from "@nats-io/transport-node";
import { addressFor } from "../src/nats-address";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import { singleSeat } from "./support/parking-ack-exit";
import { parkingSubscription } from "./support/parking-subscription";

it.each(["lost", "unsent"] as const)(
	"reconciles an out-of-order parked source after process death with its original ACK %s",
	async (fault) => {
		const generation = uniqueTopic();
		await using h = await NatsHarness.start("tck-admin", {
			generation,
			idleHeartbeat: 500,
		});
		const sub = singleSeat(uniqueTopic()),
			options = {
				profile: "single-node-test",
				liveBytes: 2 ** 20,
				parkingBytes: 2 ** 20,
				ackWaitMs: 30000,
			};
		const topology = await h.provision({
				subscriptions: [sub],
				ackWaitMs: options.ackWaitMs,
			}),
			member = topology.manifest.requireSubscription(sub);
		const control = addressFor(member.parking, generation, "control"),
			sink = addressFor(member.parking, generation);
		const live = topology.consumerReceipt(member),
			source = await h.js.consumers.get(live.stream.stream, live.durable);
		const state = async () => {
			const stored = await h.jsm.streams.getMessage(control.stream.name, {
				last_by_subj: control.subject,
			});
			assert.ok(stored);
			return JSON.parse(stored.string());
		};
		const publish = async (n: number) =>
			h.js.publish(
				addressFor(member.topic, generation).subject,
				Uint8Array.of(n),
			);
		await publish(1);
		const first = await source.next({ expires: 3000 });
		assert.ok(first);
		const origin = await h.proxy(),
			ready = Promise.withResolvers<void>(),
			parked = Promise.withResolvers<void>();
		const child = Bun.spawn(
			[
				process.execPath,
				join(__dirname, "support/parking-ack-exit.ts"),
				JSON.stringify({
					generation,
					topic: sub.topic.name,
					url: origin.url,
					send: fault === "lost",
					options,
					registration: {
						authority: topology.authority,
						streams: [
							topology.streamReceipt(member.topic),
							topology.streamReceipt(member.parking),
							topology.streamReceipt(member.parking, "replay"),
							topology.streamReceipt(member.parking, "control"),
						],
						consumers: [live, topology.consumerReceipt(member, "replay")],
					},
				}),
			],
			{
				ipc(msg) {
					if (msg === "ready") ready.resolve();
					if (msg === "parked") parked.resolve();
				},
				stderr: "inherit",
			},
		);
		try {
			await waitForResult(ready.promise, "parking process", 5000);
			const lost =
				fault === "lost" ? origin.dropRepliesAfter("+ACK") : undefined;
			first.nak(3000);
			await publish(2);
			await waitForResult(parked.promise, "native parking", 4000);
			if (lost) await waitForResult(lost, "lost positive ACK", 2000);
			child.kill("SIGKILL");
			await child.exited;
			expect(child.signalCode).toBe("SIGKILL");
			const before = await topology.inspectConsumer(h.jsm, member);
			expect(before.ack_floor.stream_seq).toBe(0);
			expect(before.num_ack_pending).toBe(fault === "lost" ? 1 : 2);
			const [entry] = (await state()).entries;
			expect(entry).toMatchObject({
				key: "live/2",
				confirmed: true,
				parkedSequence: 1,
			});
			const denied = await connect({
				servers: NATS_URL,
				user: "tck-replay",
				pass: "test",
				inboxPrefix: "_INBOX.replay",
			});
			try {
				await expect(
					denied.request(entry.ackReply, "+ACK", { timeout: 150 }),
				).rejects.toThrow();
			} finally {
				await denied.close();
			}
			expect(
				(await topology.inspectConsumer(h.jsm, member)).num_ack_pending,
			).toBe(before.num_ack_pending);
			const proxy = await h.proxy();
			const fresh = await h.startBroker({
				servers: proxy.url,
				user: "tck-runtime",
				pass: "test",
				inboxPrefix: "_INBOX.tck",
			});
			const replaceAck = async (reply: string) => {
				const saved = await h.jsm.streams.getMessage(control.stream.name, {
					last_by_subj: control.subject,
				});
				assert.ok(saved);
				const row = JSON.parse(saved.string());
				assert.equal(row.entries.length, 1);
				row.entries[0].ackReply = reply;
				await h.js.publish(control.subject, JSON.stringify(row), {
					expect: { streamName: control.stream.name, lastSequence: saved.seq },
				});
			};
			// A valid reply for the same durable but another position must never settle that source.
			if (fault === "unsent") {
				assert.ok("reply" in first && typeof first.reply === "string");
				await replaceAck(first.reply);
			}
			const repeated = proxy.stallOn("+ACK"),
				admitted: string[] = [];
			const handle = await fresh.consume(sub, async (msg) => {
				if (fault === "unsent" && msg.id === "3") {
					assert.ok(msg.disposition);
					await expect(msg.disposition.begin()).rejects.toThrow(
						"parking.ackAddress",
					);
					const native = await topology.inspectConsumer(h.jsm, member);
					expect(native.ack_floor.stream_seq).toBe(0);
					expect(native.num_ack_pending).toBe(3);
					await replaceAck(entry.ackReply);
				}
				const action = await msg.disposition?.begin();
				if (action === "held") {
					await msg.nack(100);
					return;
				}
				assert.equal(action, "invoke");
				admitted.push(msg.id);
				await msg.ack();
			});
			try {
				await publish(3);
				await waitForResult(repeated, "repeat exact positive ACK", 3000);
				expect((await state()).entries).toEqual([entry]);
				expect(admitted).toEqual([]);
				proxy.resume();
				await waitFor(
					async () =>
						(await topology.inspectConsumer(h.jsm, member)).ack_floor
							.stream_seq === 3,
					{ timeout: 7000 },
				);
				expect(admitted.toSorted()).toEqual(["1", "3"]);
				expect((await state()).entries).toEqual([]);
				expect(
					(await h.jsm.streams.info(sink.stream.name)).state.messages,
				).toBe(1);
			} finally {
				proxy.resume();
				await handle.stop();
			}
		} finally {
			child.kill();
			await child.exited;
			origin.close();
		}
	},
	15000,
);

it("returns an independently reserved parking seat when another operation already recorded the source", async () => {
	const generation = uniqueTopic();
	await using h = await NatsHarness.start("shared", { generation });
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		parkingRetry: { maxPending: 2, attemptTimeoutMs: 500 },
	});
	const topology = await h.provision({ subscriptions: [sub] }),
		member = topology.manifest.requireSubscription(sub),
		ctl = addressFor(member.parking, generation, "control");
	const state = async () => {
		const saved = await h.jsm.streams.getMessage(ctl.stream.name, {
			last_by_subj: ctl.subject,
		});
		assert.ok(saved);
		return JSON.parse(saved.string());
	};
	const broker = await h.startBroker(),
		done = Promise.withResolvers<void>();
	await broker.consume(sub, async (msg) => {
		try {
			// The low-level parking port can record before a managed invocation reserves its independent unit.
			await msg.park(member.parking, msg.body);
			expect(await msg.disposition?.begin()).toBe("invoke");
			expect((await state()).grants).toMatchObject([{ units: 1 }]);
			await msg.park(member.parking, msg.body);
			await waitFor(async () => (await state()).grants.length === 0, {
				timeout: 1500,
			});
			expect((await state()).entries).toHaveLength(1);
			await msg.ack();
			done.resolve();
		} catch (cause) {
			done.reject(cause);
		}
	});
	await broker.publish(sub.topic, Uint8Array.of(1));
	await waitForResult(done.promise, "return unspent unit", 3500);
});

it("admits the second parking send after a simultaneous native refusal releases the first reservation", async () => {
	const generation = uniqueTopic();
	await using h = await NatsHarness.start("shared", { generation });
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		execution: { slots: 1, handlerDeadlineMs: 2000 },
		parkingRetry: { maxPending: 4, attemptTimeoutMs: 1200 },
	});
	const topology = await h.provision({ subscriptions: [sub] }),
		member = topology.manifest.requireSubscription(sub),
		ctl = addressFor(member.parking, generation, "control");
	const proxy = await h.proxy(),
		left = await h.startBroker(
			{
				servers: proxy.url,
				user: "park-denied",
				pass: "test",
			},
			undefined,
			{ admission: new DeliveryAdmission() },
		),
		right = await h.startBroker(
			{ user: "park-denied", pass: "test" },
			undefined,
			{ admission: new DeliveryAdmission() },
		);
	const write = h.js.publish.bind(h.js),
		live = addressFor(member.topic, generation),
		sink = addressFor(member.parking, generation);
	const first = Promise.withResolvers<void>(),
		second = Promise.withResolvers<void>();
	const cursor = async () => {
		const row = await h.jsm.streams.getMessage(ctl.stream.name, {
			last_by_subj: ctl.subject,
		});
		assert.ok(row);
		return JSON.parse(row.string());
	};
	const blocked = proxy.stallOn(`HPUB ${sink.subject} `);
	const leftHandle = await left.consume(sub, async (msg) => {
		try {
			expect(await msg.disposition?.begin()).toBe("invoke");
			await expect(msg.park(member.parking, msg.body)).rejects.toThrow();
			first.resolve();
		} catch (e) {
			first.reject(e);
		}
	});
	try {
		await write(live.subject, Uint8Array.of(1));
		await waitForResult(blocked, "first parking write", 2000);
		const rightHandle = await right.consume(sub, async (msg) => {
			try {
				expect(msg.id).toBe("2");
				expect(await msg.disposition?.begin()).toBe("invoke");
				await expect(msg.park(member.parking, msg.body)).rejects.toThrow();
				second.resolve();
			} catch (e) {
				second.reject(e);
			}
		});
		try {
			await write(live.subject, Uint8Array.of(2));
			await waitFor(
				async () =>
					(await cursor()).entries.some(
						(e: { key: string }) => e.key === "live/2",
					),
				{ timeout: 950 },
			);
			proxy.resume();
			await waitForResult(
				Promise.all([first.promise, second.promise]),
				"both native refusals",
				2000,
			);
			const state = await cursor();
			expect(
				state.entries.map((e: { key: string; attempts: number }) => [
					e.key,
					e.attempts,
				]),
			).toEqual([
				["live/1", 1],
				["live/2", 1],
			]);
			expect(state.active).toBeUndefined();
		} finally {
			await rightHandle.stop();
		}
	} finally {
		proxy.resume();
		await leftHandle.stop();
	}
}, 6000);
