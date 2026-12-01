import { describe, expect, it } from "bun:test";
import {
	ConsumerBindingError,
	RetryPolicy,
	Subscription,
} from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { CLAIM_PAGE, CLAIM_PAGES } from "../src/consume-start-check";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";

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

function replayRoute(fixture: BrokerHarness) {
	const sub = subscription(fixture);
	const member = fixture.manifest.topics[0].subscriptions[0];
	return {
		sub,
		stream: fixture.addresses.replay(member.parking),
		group: fixture.group("orders", "h"),
	};
}

async function appendRedriven(
	fixture: BrokerHarness,
	stream: string,
	ids: readonly string[],
) {
	for (const id of ids)
		await fixture.maint.xAdd(stream, id, {
			payload: id,
			replayId: "a".repeat(64),
		});
}

async function credentialDenied(admin: BrokerHarness, command: string) {
	const username = uniqueTopic();
	await admin.maint.sendCommand([
		"ACL",
		"SETUSER",
		username,
		"on",
		">pw",
		"~*",
		"+@all",
		`-${command}`,
	]);
	return {
		redis: { url: REDIS_URL, username, password: "pw" },
		async [Symbol.asyncDispose]() {
			await admin.maint.sendCommand(["ACL", "DELUSER", username]);
		},
	};
}

async function appendAndSettle(
	fixture: BrokerHarness,
	{ stream, group }: { stream: string; group: string },
	appended: readonly string[],
	settled: number,
) {
	for (const id of appended)
		await fixture.maint.xAdd(stream, id, { payload: id });
	await fixture.maint.xReadGroup(group, "earlier", [{ key: stream, id: ">" }], {
		COUNT: settled,
	});
	await fixture.maint.xAck(stream, group, appended.slice(0, settled));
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
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-2", "100-3", "100-4", "100-5"],
				1,
			);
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
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-2", "100-3", "100-4", "100-5"],
				1,
			);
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

		it("reports the entries an XDEL removed before it resolves", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-2", "100-3", "100-4", "100-5"],
				1,
			);
			await fixture.maint.xDel(stream, "100-3");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([
				{ stream, group, after: "100-1", through: "100-3", missed: 1 },
			]);
		});

		it("reports an unknown count when the group's read count is unknown", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-2", "100-3", "100-4", "100-5"],
				1,
			);
			await fixture.maint.sendCommand([
				"XGROUP",
				"SETID",
				stream,
				group,
				"100-1",
			]);
			await fixture.maint.xTrim(stream, "MINID", "100-4");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([
				{ stream, group, after: "100-1", through: "100-3", missed: "unknown" },
			]);
		});
	});

	describe("when only settled entries were removed before the subscription starts", () => {
		it("reports nothing when the group counts the entries it read", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-3", "100-5", "100-7"],
				2,
			);
			await fixture.maint.xTrim(stream, "MINID", "100-5");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([]);
		});

		it("reports nothing when the group's read count is unknown", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-2", "100-3", "100-4", "100-5"],
				3,
			);
			await fixture.maint.sendCommand([
				"XGROUP",
				"SETID",
				stream,
				group,
				"100-3",
			]);
			await fixture.maint.xTrim(stream, "MINID", "100-4");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([]);
		});
	});

	describe("when delivered entries still pending were removed before the subscription starts", () => {
		async function pendingThenRemoved(fixture: BrokerHarness) {
			const { sub, stream, group } = competingMember(fixture);
			await appendAndSettle(
				fixture,
				{ stream, group },
				["100-1", "100-2", "100-3", "100-4"],
				1,
			);
			await fixture.maint.xReadGroup(group, "earlier", [
				{ key: stream, id: ">" },
			]);
			await fixture.maint.xTrim(stream, "MINID", "100-3");
			await fixture.maint.xDel(stream, "100-3");
			return { sub, stream, group };
		}

		it("reports each one as trimmed-pending before it resolves", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = await pendingThenRemoved(fixture);

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryIssues).toEqual([
				{ stream, group, id: "100-2", reason: "trimmed-pending" },
				{ stream, group, id: "100-3", reason: "trimmed-pending" },
			]);
		});

		it("reports removed pending entries past the first claim page", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			const ids = Array.from({ length: 151 }, (_, i) => `100-${i + 1}`);
			await Promise.all(
				ids.map((id) => fixture.maint.xAdd(stream, id, { payload: id })),
			);
			await fixture.maint.xReadGroup(group, "earlier", [
				{ key: stream, id: ">" },
			]);
			await fixture.maint.xTrim(stream, "MINID", "100-151");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryIssues.map((issue) => issue.id)).toEqual(
				ids.slice(0, 150),
			);
		});

		it("stops reporting after its last claim page", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = competingMember(fixture);
			const reported = CLAIM_PAGE * CLAIM_PAGES;
			const ids = Array.from(
				{ length: reported + CLAIM_PAGE + 1 },
				(_, i) => `100-${i + 1}`,
			);
			await Promise.all(
				ids.map((id) => fixture.maint.xAdd(stream, id, { payload: id })),
			);
			await fixture.maint.xReadGroup(group, "earlier", [
				{ key: stream, id: ">" },
			]);
			await fixture.maint.xTrim(stream, "MINID", ids[ids.length - 1]);

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryIssues.map((issue) => issue.id)).toEqual(
				ids.slice(0, reported),
			);
		});

		it("keeps only the pending entries that still exist, with their owner and delivery count", async () => {
			await using fixture = await BrokerHarness.start({
				members: [{ name: "h" }],
			});
			const { sub, stream, group } = await pendingThenRemoved(fixture);

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			const pending = await fixture.maint.xPendingRange(
				stream,
				group,
				"-",
				"+",
				10,
			);
			expect(
				pending.map((entry) => [
					String(entry.id),
					String(entry.consumer),
					entry.deliveriesCounter,
				]),
			).toEqual([["100-4", "earlier", 1]]);
		});
	});

	describe("when the credential may not claim pending entries", () => {
		it("refuses the subscription before it resolves", async () => {
			await using admin = await BrokerHarness.start();
			await using user = await credentialDenied(admin, "xautoclaim");
			await using fixture = await BrokerHarness.start({
				members: [{ name: "h" }],
				redis: user.redis,
			});

			const binding = fixture.broker.consume(
				subscription(fixture),
				async (msg) => msg.ack(),
			);

			await expect(binding).rejects.toMatchObject({
				name: ConsumerBindingError.name,
				reason: "refused",
			});
		});
	});

	describe("on the member's replay stream", () => {
		it("reports the unread entries a trim removed before it resolves", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = replayRoute(fixture);
			await appendRedriven(fixture, stream, [
				"100-1",
				"100-2",
				"100-3",
				"100-4",
			]);
			await fixture.maint.xTrim(stream, "MINID", "100-3");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([
				{ stream, group, after: "0-0", through: "100-2", missed: "unknown" },
			]);
		});

		it("reports nothing when a trim removed only redriven entries the member settled", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = replayRoute(fixture);
			await appendRedriven(fixture, stream, [
				"100-1",
				"100-3",
				"100-5",
				"100-7",
			]);
			await fixture.maint.xReadGroup(
				group,
				"earlier",
				[{ key: stream, id: ">" }],
				{
					COUNT: 2,
				},
			);
			await fixture.maint.xAck(stream, group, ["100-1", "100-3"]);
			await fixture.maint.xTrim(stream, "MINID", "100-5");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([]);
		});

		it("reports a removed pending entry as trimmed-pending before it resolves", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream, group } = replayRoute(fixture);
			await appendRedriven(fixture, stream, ["100-1", "100-2", "100-3"]);
			await fixture.maint.xReadGroup(group, "earlier", [
				{ key: stream, id: ">" },
			]);
			await fixture.maint.xDel(stream, "100-2");

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryIssues).toEqual([
				{ stream, group, id: "100-2", reason: "trimmed-pending" },
			]);
		});

		it("reports nothing for unread redriven entries while the group's read count is unknown", async () => {
			const probe = new RecordingBrokerProbe();
			await using fixture = await BrokerHarness.start(
				{ members: [{ name: "h" }] },
				probe,
			);
			const { sub, stream } = replayRoute(fixture);
			await appendRedriven(fixture, stream, ["100-1", "100-2", "100-3"]);

			await fixture.broker.consume(sub, async (msg) => msg.ack());

			expect(probe.deliveryGaps).toEqual([]);
		});
	});
});
