import { Retention } from "@joaofnds/flume";
import { FakeProbe, MAX_PAYLOAD_BYTES } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { dropsOnBroadcastWithoutRunning } from "../case-templates/drops-on-broadcast-without-running";
import { parksWithoutRunning } from "../case-templates/parks-without-running";
import { ContractFixture } from "../contract-fixture";
import { cutShort } from "../frames/cut-short";
import { ofALaterVersion } from "../frames/of-a-later-version";
import { overTheFrameLimit } from "../frames/over-the-frame-limit";
import { withPayloadNotUtf8 } from "../frames/with-payload-not-utf8";
import { declinesDuring } from "../handlers/declines-during";
import { Fault } from "../handlers/fault";
import { outcomeOf } from "../readings/outcome-of";
import { parkedAsPublished } from "../readings/parked-as-published";

const HOUR_MS = 60 * 60 * 1000;

export const envelopeCases = {
	"parks a delivery whose frame is of an envelope version it does not support as unsupported, without running its handler":
		parksWithoutRunning(ofALaterVersion, "unsupported-envelope-version"),

	"parks a delivery whose frame is cut short as an invalid envelope, without running its handler":
		parksWithoutRunning(cutShort, "invalid-envelope"),

	"parks a delivery whose payload is not UTF-8 as an invalid envelope, without running its handler":
		parksWithoutRunning(withPayloadNotUtf8, "invalid-envelope"),

	"parks a delivery whose frame is over the frame limit as an invalid envelope, without running its handler":
		parksWithoutRunning(overTheFrameLimit, "invalid-envelope"),

	"drops a broadcast delivery whose frame is of an envelope version it does not support as unsupported, without running its handler":
		dropsOnBroadcastWithoutRunning(
			ofALaterVersion,
			"unsupported-envelope-version",
		),

	"drops a broadcast delivery whose frame is cut short as an invalid envelope, without running its handler":
		dropsOnBroadcastWithoutRunning(cutShort, "invalid-envelope"),

	"reads past a parked frame cut short on redrive, leaving it parked and listed as skipped, and moves the message behind it":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const provider = new Fault();
			const handler = fixture.handler(declinesDuring(provider));
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, handler);
			await app.start();
			const truncated = cutShort();
			await fixture.resources.publish(truncated);
			await fixture.poll(
				"the cut-short delivery is parked",
				() => probe.parkedCalls.length === 1,
			);
			await app.emit(fixture.topic, "whole");
			await fixture.poll(
				"the whole delivery is parked behind it",
				() => probe.parkedCalls.length === 2,
			);
			provider.repair();

			const redriven = await app.redrive(
				{ topic: fixture.topic, subscription: "charge" },
				{
					limit: 1,
				},
			);
			await fixture.until(
				"the redriven event is handled",
				() => handler.events.items.length === 2,
			);

			const parked = await app.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{ limit: 100 },
			);

			assertClaim({
				claim:
					"the redrive moves the whole event, lists the cut-short frame as skipped, and leaves it parked",
				actual: {
					moved: redriven.moved,
					skipped: redriven.skipped.map((message) =>
						parkedAsPublished(message, truncated),
					),
					parked: parked.map((message) =>
						parkedAsPublished(message, truncated),
					),
				},
				expected: {
					moved: 1,
					skipped: [["invalid-envelope", 1, true]],
					parked: [["invalid-envelope", 1, true]],
				},
			});
		},

	"stores an emit at the payload bound and rejects one a byte over it as too large, storing nothing of it":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await app.start();

			const over = await outcomeOf(
				app.emitEncoded(fixture.topic, new Uint8Array(MAX_PAYLOAD_BYTES + 1)),
			);

			assertClaim({
				claim:
					"an emit a byte over the payload bound is rejected and not stored",
				actual: { over, stored: await fixture.resources.topicLength() },
				expected: { over: "frame-too-large", stored: 0 },
			});

			const atBound = await outcomeOf(
				app.emitEncoded(fixture.topic, new Uint8Array(MAX_PAYLOAD_BYTES)),
			);

			assertClaim({
				claim: "an emit at the payload bound is stored",
				actual: { atBound, stored: await fixture.resources.topicLength() },
				expected: { atBound: "resolved", stored: 1 },
			});
		},
};
