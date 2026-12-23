import {
	DeliveryMode,
	EventId,
	ParkedMessage,
	PermanentFailure,
	PublishRejectedError,
	Retention,
} from "@joaofnds/flume";
import {
	Envelope,
	FakeProbe,
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { ContractFixture } from "../contract-fixture";

const encoder = new TextEncoder();
const DISPATCHED_AT = new Date("2026-01-01T00:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

function frame(payload: Uint8Array): Uint8Array {
	return Envelope.encode(
		{
			id: new EventId({ producer: "tck", value: "raw" }),
			dispatchedAt: DISPATCHED_AT,
		},
		payload,
	);
}

function ofALaterVersion(): Uint8Array {
	const later = frame(encoder.encode('"charge"'));

	later[0] += 1;

	return later;
}

function cutShort(): Uint8Array {
	const whole = frame(encoder.encode('"charge"'));
	return whole.slice(0, whole.byteLength - 1);
}

function withPayloadNotUtf8(): Uint8Array {
	return frame(Uint8Array.of(0xff, 0xfe, 0xfd));
}

function overTheFrameLimit(): Uint8Array {
	return new Uint8Array(MAX_LIVE_FRAME_BYTES + 1).fill(1);
}

function outcomeOf(emit: Promise<void>): Promise<unknown> {
	return emit.then(
		() => "stored",
		(error: unknown) =>
			error instanceof PublishRejectedError ? error.reason : error,
	);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return (
		left.byteLength === right.byteLength &&
		left.every((byte, index) => byte === right[index])
	);
}

function asParked(message: ParkedMessage, published: Uint8Array): unknown {
	if (message.kind === "undecodable") return message.error;

	return [
		message.cause,
		message.deliveryCount,
		sameBytes(message.body, published),
	];
}

function parksWithoutRunning(
	body: () => Uint8Array,
	cause: string,
): ContractCase {
	return async (fixture) => {
		const probe = new FakeProbe();
		const app = fixture.instance({ probe });
		const handler = fixture.handler();

		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", handler);
		await app.start();
		const published = body();

		await fixture.publish(published);
		await fixture.poll(
			"the delivery is parked",
			() => probe.parkedCalls.length > 0,
		);

		const parked = await app.parked(fixture.topic, "charge", { limit: 100 });

		assertClaim({
			claim:
				"the delivery parks once with its cause and the bytes it arrived with, and its handler never runs",
			actual: {
				runs: handler.events.items.length,
				parked: parked.map((message) => asParked(message, published)),
			},
			expected: { runs: 0, parked: [[cause, 1, true]] },
		});
	};
}

function dropsOnBroadcastWithoutRunning(
	body: () => Uint8Array,
	cause: string,
): ContractCase {
	return async (fixture) => {
		const probe = new FakeProbe();
		const app = fixture.instance({ probe });
		const handler = fixture.handler();

		app.topic(fixture.topic);
		app.on(fixture.topic, "refresh-cache", handler, {
			delivery: DeliveryMode.Broadcast,
		});
		await app.start();

		await fixture.publish(body());
		await fixture.poll(
			"the delivery is dropped",
			() => probe.droppedCalls.length > 0,
		);

		assertClaim({
			claim:
				"the broadcast delivery drops once with its cause and counts in the subscription's status, and its handler never runs",
			actual: {
				runs: handler.events.items.length,
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: app.status().subscriptions.map((sub) => sub.dropped),
			},
			expected: { runs: 0, dropped: [cause], counted: [1] },
		});
	};
}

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
			let fixed = false;
			const handler = fixture.handler(async () => {
				if (!fixed) throw new PermanentFailure("the order cannot be charged");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);
			await app.start();
			const truncated = cutShort();
			await fixture.publish(truncated);
			await fixture.poll(
				"the cut-short delivery is parked",
				() => probe.parkedCalls.length === 1,
			);
			await app.emit(fixture.topic, "whole");
			await fixture.poll(
				"the whole delivery is parked behind it",
				() => probe.parkedCalls.length === 2,
			);
			fixed = true;

			const redriven = await app.redrive(fixture.topic, "charge", {
				limit: 1,
			});
			await fixture.until(
				"the redriven event is handled",
				() => handler.events.items.length === 2,
			);

			const parked = await app.parked(fixture.topic, "charge", { limit: 100 });

			assertClaim({
				claim:
					"the redrive moves the whole event, lists the cut-short frame as skipped, and leaves it parked",
				actual: {
					moved: redriven.moved,
					skipped: redriven.skipped.map((message) =>
						asParked(message, truncated),
					),
					parked: parked.map((message) => asParked(message, truncated)),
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
				actual: { over, stored: await fixture.topicLength() },
				expected: { over: "frame-too-large", stored: 0 },
			});

			const atBound = await outcomeOf(
				app.emitEncoded(fixture.topic, new Uint8Array(MAX_PAYLOAD_BYTES)),
			);

			assertClaim({
				claim: "an emit at the payload bound is stored",
				actual: { atBound, stored: await fixture.topicLength() },
				expected: { atBound: "stored", stored: 1 },
			});
		},
};
