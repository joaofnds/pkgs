import { describe, expect, it } from "bun:test";
import { RetryPolicy, Subscription } from "@joaofnds/flume";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness } from "./support/harness";

function subscription(fixture: BrokerHarness) {
	const member = fixture.manifest.topics[0].subscriptions[0];
	return new Subscription({
		...member,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
}

function competingMember(fixture: BrokerHarness) {
	const sub = subscription(fixture);
	return {
		sub,
		stream: fixture.stream(sub.topic),
		group: fixture.group("orders", "h"),
	};
}

async function appendAndSettleFirst(
	fixture: BrokerHarness,
	stream: string,
	group: string,
	ids: readonly string[],
) {
	for (const id of ids) await fixture.maint.xAdd(stream, id, { payload: id });
	await fixture.maint.xReadGroup(group, "earlier", [{ key: stream, id: ">" }], {
		COUNT: 1,
	});
	await fixture.maint.xAck(stream, group, ids[0]);
}

describe("consume", () => {
	describe("when unread entries were removed before the subscription starts", () => {
		it("reports the entries an XTRIM removed before it resolves", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettleFirst(fixture, stream, group, [
				"100-1",
				"100-2",
				"100-3",
				"100-4",
				"100-5",
			]);
			await fixture.maint.xTrim(stream, "MINID", "100-4");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([
				{ stream, group, after: "100-1", through: "100-3", missed: 2 },
			]);
		});

		it("reports the entries an XADD MAXLEN removed before it resolves", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettleFirst(fixture, stream, group, [
				"100-1",
				"100-2",
				"100-3",
				"100-4",
				"100-5",
			]);
			await fixture.maint.xAdd(
				stream,
				"100-6",
				{ payload: "100-6" },
				{ TRIM: { strategy: "MAXLEN", strategyModifier: "=", threshold: 2 } },
			);

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([
				{ stream, group, after: "100-1", through: "100-4", missed: 3 },
			]);
		});
	});
});
