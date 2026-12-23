import { beforeEach, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { elapsed } from "@joaofnds/flume-test-support";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RedisConnectionState } from "./redis-connection-state";
import { RedisLink } from "./redis-link";
import { FakeRedisClient } from "./test-support/fake-redis-client";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const systemClock = new SystemClock();
const LONGEST_DELAY_MS = 10_000;

describe(RedisConnectionState, () => {
	const refused = new Error("connect ECONNREFUSED");
	const loading = new Error("LOADING");
	const reset = new Error("read ECONNRESET");
	let clock: FakeClock;
	let control: FakeRedisClient;
	let publish: FakeRedisClient;
	let probe: RecordingBrokerProbe;
	let links: readonly RedisLink[];
	let state: RedisConnectionState;

	beforeEach(() => {
		clock = new FakeClock();
		control = new FakeRedisClient();
		publish = new FakeRedisClient();
		probe = new RecordingBrokerProbe();
		links = [linkTo(control), linkTo(publish)];
		state = new RedisConnectionState(links, new GuardedBrokerProbe(probe));
	});

	function linkTo(connection: FakeRedisClient): RedisLink {
		return new RedisLink({
			connection,
			name: "flume:control",
			clock,
			random: new FakeRandom(0.5),
			answerWithinMs: 30_000,
			isPermanent: () => false,
		});
	}

	function turn(): Promise<void> {
		return elapsed(0, systemClock);
	}

	async function connected(): Promise<void> {
		await Promise.all(links.map((link) => link.connect()));
		state.follow();
	}

	it("reports one outage while several connections are lost", async () => {
		await connected();

		control.drop(reset);
		publish.drop(refused);
		await turn();

		expect([probe.connectionEvents, probe.disconnectedCauses]).toEqual([
			["connected", "disconnected", "reconnected"],
			[expect.objectContaining({ message: "read ECONNRESET" })],
		]);
	});

	it("reports the return only once every connection is back", async () => {
		await connected();
		const dial = publish.holdDial();
		control.drop(reset);
		publish.drop(reset);
		await turn();
		const whileOneIsDown = [...probe.connectionEvents];

		dial.resolve();
		await turn();

		expect([whileOneIsDown, probe.connectionEvents]).toEqual([
			["connected", "disconnected"],
			["connected", "disconnected", "reconnected"],
		]);
	});

	describe("when a connection is lost before the start is done", () => {
		it("reports connected only once it is back, and no outage", async () => {
			await Promise.all(links.map((link) => link.connect()));
			const dial = control.holdDial();
			control.drop(reset);
			state.follow();
			const whileDown = [...probe.connectionEvents];

			dial.resolve();
			await turn();

			expect([whileDown, probe.connectionEvents]).toEqual([[], ["connected"]]);
		});
	});

	it("reports a start after an outage it stopped in as connected", async () => {
		await connected();
		control.drop(reset);
		state.unfollow();
		await turn();

		state.follow();

		expect(probe.connectionEvents).toEqual([
			"connected",
			"disconnected",
			"connected",
		]);
	});

	it("reports nothing of a connection lost once it no longer follows", async () => {
		await connected();
		state.unfollow();

		control.drop(reset);
		await turn();

		expect(probe.connectionEvents).toEqual(["connected"]);
	});

	describe("failed dials", () => {
		function messages(): string[] {
			return probe.dialFailedCauses.map(({ message }) => message);
		}

		it("reports each message once however many connections meet it", async () => {
			control.refuseDials(refused, loading, refused);
			publish.refuseDials(refused, refused, loading);

			void connected();
			await turn();
			clock.advance(LONGEST_DELAY_MS);
			await turn();
			clock.advance(LONGEST_DELAY_MS);
			await turn();

			expect(messages()).toEqual(["connect ECONNREFUSED", "LOADING"]);
		});

		it("reports a message again once a connection opened between", async () => {
			control.refuseDials(refused);
			const connecting = connected();
			await turn();
			clock.advance(LONGEST_DELAY_MS);
			await connecting;
			control.refuseDials(refused);

			control.drop(reset);
			await turn();

			expect(messages()).toEqual([
				"connect ECONNREFUSED",
				"connect ECONNREFUSED",
			]);
		});

		it("reports those of a reading connection, whose loss is no outage", async () => {
			const reader = new FakeRedisClient();
			const reading = linkTo(reader);
			state.reportDials(reading);
			await connected();
			await reading.connect();
			reader.refuseDials(refused);

			reader.drop(reset);
			await turn();

			expect([messages(), probe.connectionEvents]).toEqual([
				["connect ECONNREFUSED"],
				["connected"],
			]);
		});
	});
});
