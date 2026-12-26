import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	BrokerClosedError,
	CloseIncompleteError,
	EventId,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	cutOff,
	disposeInTurn,
	FaultProxy,
	nextTurn,
	pollUntil,
	reconnected,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	createFlumeInstance,
	Declarer,
	ThrowingProbe,
} from "@joaofnds/flume/adapter/testing";
import { FakeRandom, RecordingHandler } from "@joaofnds/flume/testing";
import {
	Authenticator,
	AuthorizationError,
	RequestError,
	tokenAuthenticator,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";

import { DialFailedError } from "../src/dial-failed-error";
import { NatsBroker } from "../src/nats-broker";
import { NatsBrokerAlreadyConnectedError } from "../src/nats-broker-already-connected-error";
import { FakeSecret } from "../src/test-support/fake-secret";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "../src/test-support/throwing-broker-probe";
import { UnsupportedNatsServerError } from "../src/unsupported-nats-server-error";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { declaration } from "./support/declaration";
import { deniedByServer } from "./support/denied-by-server";
import { dialFailingToClose } from "./support/dial-failing-to-close";
import { dialHeldWhileClosing } from "./support/dial-held-while-closing";
import { dialToVersion } from "./support/dial-to-version";
import { dropFirstLogin } from "./support/drop-first-login";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedBrokers } from "./support/opened-brokers";
import { OpenedFlumes } from "./support/opened-flumes";
import { RecordStream } from "./support/record-stream";
import { uniqueTestTopic } from "./support/unique-test-topic";
import { uniqueTopic } from "./support/unique-topic";
import { untilDialled } from "./support/until-dialled";
import { UserConnections } from "./support/user-connections";

const random = new SystemRandom();
const unbounded = new AbortController().signal;
const systemClock = new SystemClock();

describe(NatsBroker, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const flumes = new OpenedFlumes();
	let inspector: JetStreamInspector;
	let record: RecordStream;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
		record = new RecordStream(inspector.manager);
	});

	afterAll(() => inspector.close());

	afterEach(() => disposeInTurn(flumes, brokers));

	describe("connect", () => {
		it("authenticates with the authenticator it is given", async () => {
			const broker = brokers.create({ authenticator: asUser("billing") });
			const billing = await UserConnections.watch("billing");

			await broker.connect(unbounded);

			expect(await billing.open()).toBe(1);
		});

		it("authenticates with every authenticator of the list it is given", async () => {
			const broker = brokers.create({
				authenticator: [tokenAuthenticator("unused"), asUser("billing")],
			});
			const billing = await UserConnections.watch("billing");

			await broker.connect(unbounded);

			expect(await billing.open()).toBe(1);
		});

		it("names its connection after its instance", async () => {
			const instance = createFlumeInstance({ clock: systemClock, random });
			const broker = brokers.create({
				instance,
				authenticator: asUser("billing"),
			});
			const billing = await UserConnections.watch("billing");

			await broker.connect(unbounded);

			expect(await billing.openNames()).toEqual([`flume:${instance.id}`]);
		});

		it("dials again once the server has left a dial unanswered", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => {
				dials += 1;
			});
			proxy.holdNew();
			const broker = brokers.create({ servers: [proxy.url] });
			const connecting = broker.connect(unbounded);
			await untilDialled(proxy);

			proxy.acceptNew();

			await Promise.all([
				connecting,
				pollUntil(
					"the broker connects",
					() => broker.connected,
					15_000,
					systemClock,
				),
			]);

			expect(dials).toBe(2);
		});

		it("dials again once the server has stopped waiting for its login", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			dropFirstLogin(proxy);
			const probe = new RecordingBrokerProbe();
			const broker = brokers.create({ servers: [proxy.url], probe });

			await broker.connect(unbounded);

			expect({
				connected: broker.connected,
				dialFailures: probe.dialFailures,
			}).toEqual({
				connected: true,
				dialFailures: [
					expect.objectContaining({
						message: `could not connect to ${proxy.url}: Authentication Timeout`,
					}),
				],
			});
		});

		it("closes a connection that arrives after its signal aborted", async () => {
			const broker = brokers.create({ authenticator: asUser("billing") });
			const billing = await UserConnections.watch("billing");
			const dial = new AbortController();
			const connecting = rejectionOf(broker.connect(dial.signal));

			dial.abort();

			await connecting;
			await billing.untilOneClosed();

			expect(await billing.counts()).toEqual({ open: 0, closed: 1 });
		});

		it("reports a dial that fails after its signal aborted as a failed dial", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const probe = new RecordingBrokerProbe();
			const broker = brokers.create({ servers: [proxy.url], probe });
			const dial = new AbortController();
			const connecting = rejectionOf(broker.connect(dial.signal));
			await untilDialled(proxy);
			dial.abort();
			await connecting;

			proxy.close();

			await pollUntil(
				"the broker probe hears of the failed dial",
				() => probe.dialFailures.length === 1,
				5_000,
				systemClock,
			);

			expect(probe.abandonedConnectionFailures).toEqual([]);
		});

		it("reports a late connection it could not close", async () => {
			const refusal = new Error("the close failed");
			const probe = new RecordingBrokerProbe();
			const broker = new NatsBroker(
				createFlumeInstance({
					clock: systemClock,
					random: new SystemRandom(),
				}),
				{ servers: [brokerUrl()], replicas: 1, probe },
				dialFailingToClose(refusal),
			);
			const dial = new AbortController();
			const connecting = rejectionOf(broker.connect(dial.signal));

			dial.abort();
			await connecting;
			await broker.close(unbounded);

			expect({
				abandoned: probe.abandonedConnectionFailures,
				dials: probe.dialFailures,
			}).toEqual({
				abandoned: [expect.objectContaining({ message: refusal.message })],
				dials: [],
			});
		});

		it("keeps dialling while the server refuses connections and connects once it accepts", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => dials++);
			proxy.refuseNew();
			const broker = brokers.create({ servers: [proxy.url] });
			const connecting = broker.connect(unbounded);
			await pollUntil(
				"the broker dials twice",
				() => dials >= 2,
				5_000,
				systemClock,
			);

			proxy.acceptNew();

			await connecting;

			expect(broker.connected).toBe(true);
		});

		it("reads why the last dial failed until the server accepts", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.refuseNew();
			const broker = brokers.create({ servers: [proxy.url] });
			const connecting = broker.connect(unbounded);
			await pollUntil(
				"a dial fails",
				() => broker.dialFailure !== undefined,
				5_000,
				systemClock,
			);
			const whileRefused = broker.dialFailure;

			proxy.acceptNew();
			await connecting;

			expect([whileRefused, broker.dialFailure]).toEqual([
				expect.objectContaining({
					constructor: DialFailedError,
					servers: [proxy.url],
				}),
				undefined,
			]);
		});

		it("forgets a failed dial once it connects anew", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.refuseNew();
			const broker = brokers.create({ servers: [proxy.url] });
			const abandoned = rejectionOf(broker.connect(unbounded));
			await pollUntil(
				"a dial fails",
				() => broker.dialFailure !== undefined,
				5_000,
				systemClock,
			);
			await broker.close(unbounded);
			await abandoned;
			proxy.holdNew();

			void rejectionOf(broker.connect(unbounded));

			expect(broker.dialFailure).toBeUndefined();
		});

		it("reports why each dial before the first connection failed", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = brokers.create({ servers: ["nats://127.0.0.1:1"], probe });
			const giveUp = new AbortController();
			const connecting = rejectionOf(broker.connect(giveUp.signal));

			await pollUntil(
				"two failed dials are reported",
				() => probe.dialFailures.length >= 2,
				5_000,
				systemClock,
			);
			giveUp.abort();
			await connecting;

			const firstTwo = probe.dialFailures.slice(0, 2);

			expect(firstTwo.map(({ message }) => message)).toEqual([
				"could not connect to nats://127.0.0.1:1: connection refused",
				"could not connect to nats://127.0.0.1:1: connection refused",
			]);
		});

		it("keeps serving on its first connection after refusing a second", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			await Promise.allSettled([broker.connect(unbounded)]);

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await record.entry(`flume_topology.topic.${token}`)).toEqual(
				expect.objectContaining({ seq: expect.any(Number) }),
			);
		});

		describe("when its user may not use JetStream", () => {
			it("closes its connection", async () => {
				const broker = brokers.create({ authenticator: asUser("nojs") });
				const refused = await UserConnections.watch("nojs");

				const failure = await rejectionOf(broker.connect(unbounded));
				await refused.untilOneClosed();

				expect({ failure, connections: await refused.counts() }).toEqual({
					failure: expect.objectContaining({
						constructor: DialFailedError,
						servers: [brokerUrl()],
						cause: deniedByServer(),
					}),
					connections: { open: 0, closed: 1 },
				});
			});
		});

		describe("when its signal has already aborted", () => {
			it("dials nothing", async () => {
				let dials = 0;
				using proxy = await FaultProxy.start(brokerUrl(), () => {
					dials += 1;
				});
				const broker = brokers.create({ servers: [proxy.url] });
				const reason = new Error("gave up");

				const rejection = await rejectionOf(
					broker.connect(AbortSignal.abort(reason)),
				);
				await broker.close(unbounded);

				expect({ rejection, dials }).toEqual({ rejection: reason, dials: 0 });
			});
		});

		describe("when given tls: servers", () => {
			it("never connects in the clear", async () => {
				let dials = 0;
				using proxy = await FaultProxy.start(brokerUrl(), () => dials++);
				const broker = brokers.create({
					servers: [proxy.url.replace("nats:", "tls:")],
				});
				const deadline = new AbortController();
				const reason = new Error("gave up");

				const failure = rejectionOf(broker.connect(deadline.signal));
				await pollUntil(
					"the broker dials twice",
					() => dials >= 2,
					5_000,
					systemClock,
				);
				deadline.abort(reason);

				expect([await failure, broker.connected]).toEqual([reason, false]);
			});
		});

		describe("when the server refuses its credentials", () => {
			it("rejects at once", async () => {
				const broker = brokers.create({
					authenticator: usernamePasswordAuthenticator("billing", "wrong"),
				});

				const failure = await rejectionOf(broker.connect(unbounded));

				expect(failure).toEqual(
					expect.objectContaining({
						constructor: DialFailedError,
						servers: [brokerUrl()],
						cause: expect.objectContaining({ constructor: AuthorizationError }),
					}),
				);
			});
		});

		describe("when the server is older than flume needs", () => {
			it("rejects at once and closes its connection", async () => {
				const broker = new NatsBroker(
					createFlumeInstance({ clock: systemClock, random }),
					{
						servers: [brokerUrl()],
						replicas: 1,
						authenticator: asUser("billing"),
						probe: new RecordingBrokerProbe(),
					},
					dialToVersion("2.12.2"),
				);
				const billing = await UserConnections.watch("billing");

				const failure = await rejectionOf(broker.connect(unbounded));
				await billing.untilOneClosed();

				expect(failure).toEqual(
					expect.objectContaining({
						constructor: UnsupportedNatsServerError,
						version: "2.12.2",
						problem: "older",
					}),
				);
			});
		});

		describe("when it has connected already", () => {
			it("refuses a second connect without dialling again", async () => {
				const broker = brokers.create({ authenticator: asUser("billing") });
				await broker.connect(unbounded);
				const billing = await UserConnections.watch("billing");

				const failure = await rejectionOf(broker.connect(unbounded));

				expect([failure, await billing.open()]).toEqual([
					expect.any(NatsBrokerAlreadyConnectedError),
					0,
				]);
			});
		});

		describe("when the first connect is still dialling", () => {
			it("refuses a second", async () => {
				const broker = brokers.create({ authenticator: asUser("billing") });
				const billing = await UserConnections.watch("billing");

				const outcomes = await Promise.allSettled([
					broker.connect(unbounded),
					broker.connect(unbounded),
				]);

				expect({ outcomes, open: await billing.open() }).toEqual({
					outcomes: [
						{ status: "fulfilled", value: undefined },
						{
							status: "rejected",
							reason: expect.any(NatsBrokerAlreadyConnectedError),
						},
					],
					open: 1,
				});
			});
		});

		describe("when the server has not answered the handshake", () => {
			it("rejects with its signal's reason", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				proxy.holdNew();
				const broker = brokers.create({ servers: [proxy.url] });
				const dial = new AbortController();
				const reason = new Error("gave up");
				const connecting = rejectionOf(broker.connect(dial.signal));
				await untilDialled(proxy);

				dial.abort(reason);

				expect(await connecting).toBe(reason);
			});
		});

		describe("when a close overtakes the connect", () => {
			it("rejects it and closes its connection once it arrives", async () => {
				const broker = brokers.create({ authenticator: asUser("billing") });
				const billing = await UserConnections.watch("billing");
				const connecting = rejectionOf(broker.connect(unbounded));

				await broker.close(unbounded);

				const failure = await connecting;
				await billing.untilOneClosed();

				expect({
					failure,
					connected: broker.connected,
					connections: await billing.counts(),
				}).toEqual({
					failure: expect.objectContaining({ constructor: BrokerClosedError }),
					connected: false,
					connections: { open: 0, closed: 1 },
				});
			});
		});
	});

	describe("when the probes throw", () => {
		it("keeps its connection while it delivers", async () => {
			const topic = uniqueTopic();
			const handler = new RecordingHandler();
			const flume = flumes.open({
				broker: {
					authenticator: asUser("billing"),
					probe: new ThrowingBrokerProbe(),
				},
				probe: new ThrowingProbe(),
			});
			flume.topic(topic.name);
			flume.on({ topic: topic.name, subscription: "invoice" }, handler, {
				slots: 1,
			});
			await flume.start();
			const billing = await UserConnections.watch("billing");

			await flume.emit(topic.name, "first");
			await flume.emit(topic.name, "second");
			await pollUntil(
				"both events are handled",
				() => handler.events.length === 2,
				10_000,
				systemClock,
			);

			expect(await billing.counts()).toEqual({ open: 0, closed: 0 });
		});
	});

	describe("close", () => {
		it("ends a connection that stops answering without waiting on the server", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const broker = await brokers.connect({ servers: [proxy.url] });
			await new Declarer(broker.topology).declare(declaration(topic));
			proxy.silence();
			const publishing = rejectionOf(
				broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);
			let closed = false;

			void broker.close(unbounded).then(() => {
				closed = true;
			});

			await pollUntil("the close resolves", () => closed, 5_000, systemClock);

			expect({
				publish: await publishing,
				open: proxy.activeConnections,
			}).toEqual({ publish: expect.any(RequestError), open: 0 });
		});

		it("resolves only once its connection has closed", async () => {
			const released = Promise.withResolvers<void>();
			const broker = new NatsBroker(
				createFlumeInstance({ clock: systemClock, random }),
				{
					servers: [brokerUrl()],
					replicas: 1,
					probe: new RecordingBrokerProbe(),
				},
				dialHeldWhileClosing(released.promise),
			);
			await broker.connect(unbounded);
			let closed = false;

			const closing = broker.close(unbounded).then(() => {
				closed = true;
			});
			await nextTurn();
			const closedEarly = closed;
			released.resolve();
			await closing;

			expect(closedEarly).toBe(false);
		});

		describe("when its signal aborts", () => {
			it("rejects naming the connection still closing", async () => {
				const released = Promise.withResolvers<void>();
				const broker = new NatsBroker(
					createFlumeInstance({ clock: systemClock, random }),
					{
						servers: [brokerUrl()],
						replicas: 1,
						probe: new RecordingBrokerProbe(),
					},
					dialHeldWhileClosing(released.promise),
				);
				await broker.connect(unbounded);
				const deadline = new AbortController();
				const reason = new Error("close deadline");
				const closing = rejectionOf(broker.close(deadline.signal));

				deadline.abort(reason);
				const failure = await Promise.race([closing, nextTurn()]);
				released.resolve();

				expect({ failure, connected: broker.connected }).toEqual({
					failure: expect.objectContaining({
						constructor: CloseIncompleteError,
						outstanding: [brokerUrl()],
						cause: reason,
					}),
					connected: false,
				});
			});

			it("rejects naming the connection still dialling", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				proxy.holdNew();
				const broker = brokers.create({
					servers: [proxy.url],
					probe: new RecordingBrokerProbe(),
				});
				const connecting = rejectionOf(broker.connect(unbounded));
				await untilDialled(proxy);
				const deadline = new AbortController();
				const reason = new Error("close deadline");
				const closing = rejectionOf(broker.close(deadline.signal));

				deadline.abort(reason);

				expect([await closing, await connecting]).toEqual([
					expect.objectContaining({
						constructor: CloseIncompleteError,
						outstanding: [proxy.url],
						cause: reason,
					}),
					expect.objectContaining({ constructor: BrokerClosedError }),
				]);
			});
		});
	});

	describe("connected", () => {
		it("reads connected once connected", async () => {
			const broker = await brokers.connect();

			expect(broker.connected).toBe(true);
		});

		it("reads disconnected once closed", async () => {
			const broker = await brokers.connect();

			await broker.close(unbounded);

			expect(broker.connected).toBe(false);
		});

		it("reports connected to its broker probe once connected", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = brokers.create({ probe });

			await broker.connect(unbounded);

			expect(probe.connectionEvents).toEqual(["connected"]);
		});

		it("reports no outage of a connection lost before it could serve", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => {
				dials += 1;
			});
			const probe = new RecordingBrokerProbe();
			const broker = brokers.create({ servers: [proxy.url], probe });
			const lookedUp = proxy.stallOn("$JS.API.INFO");
			void rejectionOf(broker.connect(unbounded));
			await lookedUp;

			proxy.sever();
			await pollUntil(
				"the driver dials again",
				() => dials >= 2,
				5_000,
				systemClock,
			);

			expect(probe.connectionEvents).toEqual([]);
		});

		it("reports a connect after a close as connected, with no outage", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = brokers.create({ probe });
			await broker.connect(unbounded);
			await broker.close(unbounded);

			await broker.connect(unbounded);

			expect([probe.connectionEvents, broker.connected]).toEqual([
				["connected", "connected"],
				true,
			]);
		});

		it("reads disconnected while the server is unreachable and connected once it returns", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ servers: [proxy.url] });
			await cutOff(proxy, () => broker.connected, systemClock);
			const whileUnreachable = broker.connected;

			await reconnected(proxy, () => broker.connected, systemClock);

			expect({ whileUnreachable, onceBack: broker.connected }).toEqual({
				whileUnreachable: false,
				onceBack: true,
			});
		});
	});

	describe("when its authenticator fails", () => {
		it.each<[string, (secret: FakeSecret) => Authenticator]>([
			[
				"by throwing",
				(secret) =>
					usernamePasswordAuthenticator("billing", () => secret.read()),
			],
			[
				"by rejecting its promise",
				(secret) => async () => ({ user: "billing", pass: secret.read() }),
			],
		])(
			"connects again once the server is back, %s",
			async (_, authenticatorReading) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const secret = new FakeSecret("billing");
				const broker = await brokers.connect({
					servers: [proxy.url],
					authenticator: authenticatorReading(secret),
				});
				secret.lose();
				await cutOff(proxy, () => broker.connected, systemClock);

				await reconnected(proxy, () => broker.connected, systemClock);

				expect(broker.connected).toBe(true);
			},
		);
	});

	describe("when the server refuses its credentials after an outage", () => {
		it("reports why, and reads it as the dial's failure", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const secret = new FakeSecret("billing");
			const probe = new RecordingBrokerProbe();
			const broker = await brokers.connect({
				servers: [proxy.url],
				probe,
				authenticator: usernamePasswordAuthenticator("billing", () =>
					secret.read(),
				),
			});
			secret.rotate("no longer valid");

			proxy.sever();
			await pollUntil(
				"the refused redial is reported",
				() => probe.dialFailures.length > 0,
				10_000,
				systemClock,
			);

			expect([probe.dialFailures, broker.dialFailure]).toEqual([
				[expect.objectContaining({ name: "AuthorizationError" })],
				expect.any(AuthorizationError),
			]);
		});
	});

	describe("when the server refuses every redial", () => {
		it("waits on the reconnect delay curve before each redial", async () => {
			const dialledAt: number[] = [];
			using proxy = await FaultProxy.start(brokerUrl(), () =>
				dialledAt.push(systemClock.monotonicNow()),
			);
			const broker = brokers.create({
				servers: [proxy.url],
				random: new FakeRandom(0.5),
			});
			await broker.connect(unbounded);
			proxy.refuseNew();

			proxy.sever();
			await pollUntil(
				"four redials arrive",
				() => dialledAt.length >= 5,
				10_000,
				systemClock,
			);

			const redials = dialledAt.slice(1, 5);
			const curve = [250, 500, 1_000];
			const tooSoon = curve.filter(
				(delayMs, index) => redials[index + 1] - redials[index] < delayMs,
			);

			expect(tooSoon).toEqual([]);
		});
	});
});
