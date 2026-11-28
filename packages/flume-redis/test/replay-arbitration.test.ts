import { expect, it } from "bun:test";
import { RetryPolicy, Subscription } from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { BrokerHarness } from "./support/harness";

it.each(["live", "replay", "both"] as const)(
	"drains %s backlog with one shared slot and no empty-route block",
	async (hot) => {
		await using h = await BrokerHarness.start({
			members: [{ name: "ship", execution: { slots: 1 } }],
			readTimeout: 1000,
			readCount: 1,
		});
		const member = h.manifest.topics[0].subscriptions[0],
			live = h.stream(member.topic),
			replay = h.addresses.replay(member.parking);
		const group = h.addresses.group(member, "");
		const sub = new Subscription({
			...member,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		});
		const writes = [];
		for (let i = 1; i <= 32; i++) {
			if (hot !== "replay")
				writes.push(h.maint.xAdd(live, `${i}-0`, { payload: "live" }));
			if (hot !== "live")
				writes.push(
					h.maint.xAdd(replay, `${i}-0`, {
						payload: "replay",
						replayId: "a".repeat(64),
					}),
				);
		}
		await Promise.all(writes);
		const handled: string[] = [];
		const first = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		const consumer = await h.broker.consume(sub, async (msg) => {
			const route = msg.provenance?.route;
			if (!route) throw new Error("missing physical route");
			expect(Buffer.from(msg.body).toString()).toBe(route);
			expect(msg.replayId).toBe(
				route === "replay" ? "a".repeat(64) : undefined,
			);
			if (!handled.length) {
				first.resolve();
				await resume.promise;
			}
			await msg.ack();
			handled.push(route);
		});
		try {
			await first.promise;
			const pending = await Promise.all(
				[live, replay].map((key) => h.maint.xPending(key, group)),
			);
			expect(pending.reduce((sum, p) => sum + p.pending, 0)).toBe(1);
			const start = performance.now();
			resume.resolve();
			await waitFor(() => handled.length === writes.length, { timeout: 2000 });
			expect(performance.now() - start).toBeLessThan(1500);
			if (hot === "both")
				for (let i = 0; i < handled.length; i += 2)
					expect(handled.slice(i, i + 2).sort()).toEqual(["live", "replay"]);
			for (const key of [live, replay])
				expect((await h.maint.xPending(key, group)).pending).toBe(0);
		} finally {
			resume.resolve();
			await consumer.stop();
		}
	},
);

it("falls through a stale replay backlog observation when another process has drained the stream", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "ship", execution: { slots: 1 } }],
		readCount: 1,
		readTimeout: 1000,
	});
	const member = h.manifest.topics[0].subscriptions[0],
		replay = h.addresses.replay(member.parking),
		group = h.addresses.group(member, "");
	for (const id of ["1-0", "2-0"])
		await h.maint.xAdd(replay, id, {
			payload: "replay",
			replayId: "f".repeat(64),
		});
	const first = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const handled: string[] = [];
	const consumer = await h.broker.consume(
		new Subscription({
			...member,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		}),
		async (message) => {
			const route = message.provenance?.route;
			if (!route) throw new Error("missing route");
			if (!handled.length) {
				first.resolve();
				await release.promise;
			}
			await message.ack();
			handled.push(route);
		},
	);
	try {
		await first.promise;
		expect(
			(
				await h.maint.xReadGroup(
					group,
					"competitor",
					[{ key: replay, id: ">" }],
					{ COUNT: 1 },
				)
			)?.[0].messages.map((e) => String(e.id)),
		).toEqual(["2-0"]);
		for (let i = 0; i < 8; i++)
			await h.broker.publish(member.topic, Buffer.from("fresh"));
		release.resolve();
		await waitFor(() => handled.length === 9, { timeout: 750 });
		expect(handled).toEqual(["replay", ...Array(8).fill("live")]);
		expect(
			(
				await h.maint.xPendingRange(replay, group, "2-0", "2-0", 1)
			)[0].consumer.toString(),
		).toBe("competitor");
	} finally {
		release.resolve();
		await consumer.stop();
	}
});
