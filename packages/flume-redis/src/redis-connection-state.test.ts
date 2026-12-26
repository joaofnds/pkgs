import { beforeEach, describe, expect, it } from "bun:test";

import { nextTurn } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RedisConnectionState } from "./redis-connection-state";
import { RedisLink } from "./redis-link";
import { FakeRedisClient } from "./test-support/fake-redis-client";
import { linkOver } from "./test-support/link-over";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { startedWith } from "./test-support/started-with";

const LONGEST_DELAY_MS = 10_000;

describe(RedisConnectionState, () => {
	const control = new FakeRedisClient();
	const publish = new FakeRedisClient();
	const refused = new Error("connect ECONNREFUSED");
	const loading = new Error("LOADING");
	const reset = new Error("read ECONNRESET");
	let clock: FakeClock;
	let probe: RecordingBrokerProbe;
	let links: readonly RedisLink[];
	let state: RedisConnectionState;

	beforeEach(() => {
		clock = new FakeClock();
		control.reset();
		publish.reset();
		probe = new RecordingBrokerProbe();
		links = [linkOver(control, clock), linkOver(publish, clock)];
		state = new RedisConnectionState(links, new GuardedBrokerProbe(probe));
	});

	it("reports one outage while several connections are lost", async () => {
		await startedWith(links, state);

		control.drop(reset);
		publish.drop(refused);
		await nextTurn();

		expect([probe.connectionEvents, probe.disconnectedCauses]).toEqual([
			["connected", "disconnected", "reconnected"],
			[expect.objectContaining({ message: "read ECONNRESET" })],
		]);
	});

	it("reports the return only once every connection is back", async () => {
		await startedWith(links, state);
		const dial = publish.holdDial();
		control.drop(reset);
		publish.drop(reset);
		await nextTurn();
		const whileOneIsDown = Array.from(probe.connectionEvents);

		dial.resolve();
		await nextTurn();

		expect([whileOneIsDown, probe.connectionEvents]).toEqual([
			["connected", "disconnected"],
			["connected", "disconnected", "reconnected"],
		]);
	});

	it("reports a start after an outage it stopped in as connected", async () => {
		await startedWith(links, state);
		control.drop(reset);
		state.unfollow();
		await nextTurn();

		state.follow();

		expect(probe.connectionEvents).toEqual([
			"connected",
			"disconnected",
			"connected",
		]);
	});

	it("reports nothing of a connection lost once it no longer follows", async () => {
		await startedWith(links, state);
		state.unfollow();

		control.drop(reset);
		await nextTurn();

		expect(probe.connectionEvents).toEqual(["connected"]);
	});

	describe("when a connection is lost before the start is done", () => {
		it("reports connected only once it is back, and no outage", async () => {
			await Promise.all(
				links.map((link) => link.connect(new AbortController().signal)),
			);
			const dial = control.holdDial();
			control.drop(reset);
			state.follow();
			const whileDown = Array.from(probe.connectionEvents);

			dial.resolve();
			await nextTurn();

			expect([whileDown, probe.connectionEvents]).toEqual([[], ["connected"]]);
		});
	});

	describe("failed dials", () => {
		it("reports each message once however many connections meet it", async () => {
			control.refuseDials(refused, loading, refused);
			publish.refuseDials(refused, refused, loading);

			void startedWith(links, state);
			await nextTurn();
			clock.advance(LONGEST_DELAY_MS);
			await nextTurn();
			clock.advance(LONGEST_DELAY_MS);
			await nextTurn();

			expect(probe.dialFailedMessages).toEqual([
				"connect ECONNREFUSED",
				"LOADING",
			]);
		});

		it("reports a message again once a connection opened between", async () => {
			control.refuseDials(refused);
			const connecting = startedWith(links, state);
			await nextTurn();
			clock.advance(LONGEST_DELAY_MS);
			await connecting;
			control.refuseDials(refused);

			control.drop(reset);
			await nextTurn();

			expect(probe.dialFailedMessages).toEqual([
				"connect ECONNREFUSED",
				"connect ECONNREFUSED",
			]);
		});

		it("reports those of a reading connection, whose loss is no outage", async () => {
			const reader = new FakeRedisClient();
			const reading = linkOver(reader, clock);
			state.reportDials(reading);
			await startedWith(links, state);
			await reading.connect(new AbortController().signal);
			reader.refuseDials(refused);

			reader.drop(reset);
			await nextTurn();

			expect([probe.dialFailedMessages, probe.connectionEvents]).toEqual([
				["connect ECONNREFUSED"],
				["connected"],
			]);
		});
	});
});
