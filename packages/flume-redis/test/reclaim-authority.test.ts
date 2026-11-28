import { expect, it } from "bun:test";
import { RetryPolicy, Subscription } from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";

it.each(["settled", "transferred"] as const)(
	"skips a claimed entry %s before Redis returns its pending evidence",
	async (disposition) => {
		using proxy = await FaultProxy.start(REDIS_URL);
		const probe = new RecordingBrokerProbe();
		await using fixture = await BrokerHarness.start(
			{
				members: [{ name: "h" }],
				redis: { url: proxy.url },
				consumerName: "current",
			},
			probe,
		);
		const member = fixture.manifest.topics[0].subscriptions[0];
		const sub = new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		});
		const stream = fixture.stream(member.topic),
			group = fixture.group("orders", "h");
		const id = await fixture.maint.xAdd(stream, "*", { payload: "raced" });
		await fixture.maint.xReadGroup(group, "earlier", [
			{ key: stream, id: ">" },
		]);
		await fixture.maint.xClaim(stream, group, "earlier", 0, id, {
			IDLE: 120000,
		});
		const seen: string[] = [];
		const ready = await fixture.broker.prepare(sub, async (msg) => {
			seen.push(msg.id);
			await msg.ack();
		});
		const xp = proxy.stallOn("$8\r\nXPENDING\r\n");
		await ready.activate();
		await xp;
		if (disposition === "settled") await fixture.maint.xAck(stream, group, id);
		else await fixture.maint.xClaim(stream, group, "different", 0, id);
		const sentinel = await fixture.maint.xAdd(stream, "*", { payload: "next" });
		proxy.resume();

		await waitFor(() => seen.includes(String(sentinel)));
		expect(seen).toEqual([String(sentinel)]);
		expect(probe.deliveryIssues).toContainEqual({
			stream,
			group,
			id: String(id),
			reason: disposition === "settled" ? "missing-pending" : "changed-owner",
		});
	},
);

it("gives a fresh sentinel the next available turn while eligible reclaim work remains", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "h", execution: { slots: 1 } }],
		readCount: 1,
		reclaim: { interval: 250, staggerMs: 0 },
	});
	const member = h.manifest.topics[0].subscriptions[0];
	const sub = new Subscription({
		...member,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
	const stream = h.stream(member.topic),
		group = h.group("orders", "h");
	for (let i = 0; i < 4; i++)
		await h.broker.publish(member.topic, Buffer.from("pending"));
	await h.maint.xReadGroup(group, "earlier", [{ key: stream, id: ">" }], {
		COUNT: 4,
	});
	await h.makePendingEligible("orders", group);
	const first = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const seen: number[] = [];
	try {
		await h.broker.consume(sub, async (msg) => {
			seen.push(msg.deliveryCount);
			if (seen.length === 1) {
				first.resolve();
				await release.promise;
			}
			await msg.ack();
		});
		await first.promise;
		await h.broker.publish(member.topic, Buffer.from("fresh"));
		await Bun.sleep(300);
		release.resolve();
		await waitFor(() => seen.length >= 2);
		expect(seen.slice(0, 2)).toEqual([2, 1]);
	} finally {
		release.resolve();
	}
});

it("confirms group settlement when an already-submitted XACK crosses a forced ownership transfer", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		consumerName: "original",
		members: [{ name: "h", execution: { slots: 1 } }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		group = h.group("orders", "h"),
		stream = h.stream(member.topic);
	const sub = new Subscription({
		...member,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
	const settled = Promise.withResolvers<void>();
	const blocked = proxy.stallOn("XACK");
	try {
		await h.broker.consume(sub, async (msg) => {
			try {
				await msg.ack();
				settled.resolve();
			} catch (cause) {
				settled.reject(cause);
			}
		});
		await h.broker.publish(member.topic, Buffer.from("in flight"));
		await blocked;
		// Force only the broker's idle clock past the lease while the native XACK
		// is already in the proxy. This exercises command attribution, not timing.
		await h.makePendingEligible("orders", group);
		const claim = await h.maint.xAutoClaim(
			stream,
			group,
			"replacement",
			30000,
			"0",
			{ COUNT: 1 },
		);
		expect(claim.messages.length).toBe(1);
		const [pending] = await h.maint.xPendingRange(stream, group, "-", "+", 1);
		expect([String(pending.consumer), pending.deliveriesCounter]).toEqual([
			"replacement",
			2,
		]);
		proxy.resume();
		await settled.promise;
		expect((await h.maint.xPending(stream, group)).pending).toBe(0);
	} finally {
		proxy.resume();
	}
});
