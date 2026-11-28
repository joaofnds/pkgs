import assert from "node:assert/strict";
import dns from "node:dns";
import { setTimeout as delay } from "node:timers/promises";
import { Topic, TopologyManifest } from "@joaofnds/flume";
import { TimeoutError } from "@nats-io/transport-node";
import { NatsStreamsBroker, NatsTopology } from "../../src";
import { socketOf } from "../../src/nats-dial";
import { NatsSession } from "../../src/nats-session";

async function verify() {
	const intercepted = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const lookup = dns.lookup;
	const mode = process.env.FLUME_DNS_MODE;
	const delayedRecovery = mode === "delayed-recovery";
	const temporary = mode === "temporary-dns";
	let hold = mode === "initial";
	let resolutions = 0;
	// Hold the completion of a real OS lookup in this isolated process.
	Reflect.set(
		dns,
		"lookup",
		(
			host: string,
			opts: dns.LookupAllOptions,
			done: (
				err: NodeJS.ErrnoException | null,
				addresses: dns.LookupAddress[],
			) => void,
		) => {
			if (host !== "held.flume.test") return lookup(host, opts, done);
			resolutions++;
			lookup("localhost", opts, (error, addresses) => {
				if (hold) intercepted.resolve();
				if (temporary && hold) {
					done(
						Object.assign(new Error("temporary hostname lookup failure"), {
							code: "EAI_AGAIN",
							syscall: "getaddrinfo",
						}),
						[],
					);
					return;
				}
				const permission = hold ? release.promise : Promise.resolve();
				void permission.then(() =>
					done(
						error,
						addresses.filter((a) => a.family === 4),
					),
				);
			});
		},
	);
	const generation = process.env.FLUME_DNS_GENERATION,
		saved = process.env.FLUME_DNS_RECEIPTS;
	assert(generation && saved);
	const broker = new NatsStreamsBroker({
		topology: new NatsTopology(
			new TopologyManifest({
				generation,
				topics: [{ name: "recovered", subscriptions: [] }],
			}),
			{ streams: JSON.parse(saved), consumers: [] },
			{
				profile: "single-node-test",
				ackWaitMs: 30000,
				liveBytes: 1024 ** 2,
				parkingBytes: 1024 ** 2,
			},
		),
		nats: {
			servers: process.env.FLUME_DNS_TEST_URL,
			user: "shared",
			pass: "test",
			timeout: 150,
			maxReconnectAttempts: 2,
			reconnectDelayHandler: () => 250,
			resolve: mode !== "native-net",
		},
		managedReplacement:
			mode === "managed" || delayedRecovery || temporary
				? {
						initialMs: 20,
						maximumMs: 50,
						attemptTimeoutMs: 250,
						episodeTimeoutMs: delayedRecovery ? 2000 : 1000,
						startsPerMinute: 1,
					}
				: undefined,
	});
	try {
		const original = broker.lifetime;
		const started = performance.now();
		if (mode === "initial") {
			const lost = assert.rejects(broker.connect(), TimeoutError);
			await intercepted.promise;
			await lost;
			assert(performance.now() - started < 700);
		} else {
			await broker.connect();
			const session = Reflect.get(broker, "connection") as NatsSession;
			const socket = socketOf(session.nc);
			assert(socket);
			hold = true;
			socket.destroy();
			await intercepted.promise;
			if (delayedRecovery || temporary) {
				const cause = await session.nc.closed();
				if (temporary) {
					assert(cause instanceof Error && "code" in cause);
					assert.equal(cause.code, "EAI_AGAIN");
					assert.equal(resolutions, 3);
				} else {
					// Native retry has exhausted its server, but the DNS call still owns
					// physical work. Wait longer than the 250 ms attempt budget.
					await delay(400);
					assert.equal(resolutions, 2);
				}
				hold = false;
				release.resolve();
				const limit = performance.now() + 1800;
				while (original.state.status === "stalled" && performance.now() < limit)
					await delay(5);
				assert.equal(original.state.status, "running");
				await broker.publish(new Topic("recovered"), Uint8Array.of(73));
				await broker.close();
				return;
			}
			const outcome = await original.terminal;
			assert.equal(outcome.status, "terminal");
			assert(performance.now() - started < 2500);
		}
		const closing = performance.now();
		await assert.rejects(broker.close(), TimeoutError);
		assert(performance.now() - closing < 700);
		await assert.rejects(broker.connect(), { name: "BrokerNotConnectedError" });
		assert.equal(resolutions, mode === "initial" ? 1 : 2);
		release.resolve();
		const end = performance.now() + 1000;
		while (!Reflect.get(broker, "closed") && performance.now() < end)
			await delay(5);
		assert.equal(Reflect.get(broker, "closed"), true);
		assert.equal(Reflect.get(broker, "dialDebt"), undefined);
		assert.equal(original.state.status, "terminal");
	} finally {
		release.resolve();
		Reflect.set(dns, "lookup", lookup);
	}
}
void verify().catch((cause) => {
	console.error(cause);
	process.exitCode = 1;
});
