import { expect, it } from "bun:test";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { claimParkingSource } from "../src/claim-parking-source";
import { createReadClient } from "../src/clients";
import { redisNow } from "../src/redis-parking-native";
import { BrokerHarness, REDIS_URL } from "./support/harness";

it("leaves an early own recovery's source with the consumer that claimed it at its native idle time", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({ members: [{ name: "ship" }] });
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		group = h.addresses.group(member, ""),
		minIdleTime = 1000;
	const id = String(await h.maint.xAdd(stream, "*", { payload: "held" }));
	await h.maint.xReadGroup(group, "original", [{ key: stream, id: ">" }]);
	const recoverThrough = redisNow(await h.maint.sendCommand(["TIME"]));
	await waitFor(
		async () => redisNow(await h.maint.sendCommand(["TIME"])) > recoverThrough,
	);
	const reader = createReadClient({ url: proxy.url });
	await reader.connect();
	try {
		const stalled = proxy.stallOn("$6\r\nXCLAIM\r\n");
		const claim = claimParkingSource(
			reader,
			{
				stream,
				group,
				id,
				consumer: "original",
				minIdleTime,
				recoverThrough,
				key: h.addresses.parkingState(member.parking),
				revision: h.registration.revision,
				limit: member.parkingRetry.maxPending,
				operation: `live:${id}`,
			},
			() => {},
		);
		await waitForResult(stalled, "early recovery claim");
		await waitFor(
			async () =>
				(await h.maint.xClaim(stream, group, "successor", minIdleTime, id))
					.length === 1,
		);

		proxy.resume();

		expect(await claim).toBeUndefined();
		const [pending] = await h.maint.xPendingRange(stream, group, id, id, 1);
		expect([String(pending.consumer), pending.deliveriesCounter]).toEqual([
			"successor",
			2,
		]);
	} finally {
		proxy.resume();
		reader.destroy();
	}
});
