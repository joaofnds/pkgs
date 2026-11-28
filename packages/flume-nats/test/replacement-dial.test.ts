import { expect, it } from "bun:test";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { Topic } from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { NatsStreamsBroker } from "../src";
import { addressFor } from "../src/nats-address";
import { closeConnection, startDial } from "../src/nats-dial";
import { NatsSession } from "../src/nats-session";
import { resolveOptions } from "../src/options";
import { NatsHarness } from "./support/nats-harness";
import {
	fixtureManifest,
	RegisteredFixture,
} from "./support/registered-topology";

it.each(["INFO", "TLS"])(
	"discards the physical dial while the peer withholds the %s handshake",
	async (phase) => {
		await using _harness = await NatsHarness.start();
		let accepted: Socket | undefined;
		await using listener = createServer((peer) => {
			peer.on("error", () => {});
			accepted = peer;
			peer.resume();
		});
		listener.listen(0, "127.0.0.1");
		await once(listener, "listening");
		const address = listener.address();
		if (!address || typeof address === "string")
			throw new Error("missing TCP port");
		const cancel = new AbortController();
		const opening = startDial(
			{
				servers: `127.0.0.1:${address.port}`,
				reconnect: false,
				tls: phase === "TLS" ? { handshakeFirst: true } : undefined,
			},
			cancel.signal,
			250,
		);
		const outcome = opening.result.then(
			() => undefined,
			(cause: unknown) => cause,
		);
		try {
			await waitFor(() => accepted !== undefined, { timeout: 1000 });
			cancel.abort();
			expect(await outcome).toBeDefined();
			await opening.retired;
			await waitFor(() => accepted?.destroyed === true, { timeout: 250 });
		} finally {
			cancel.abort();
			accepted?.destroy();
		}
	},
);

async function runDnsCase(mode: string, expectedDials: number) {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start();
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const url = new URL(proxy.url);
	url.hostname = "held.flume.test";
	const topic = new Topic("recovered");
	const fixture = new RegisteredFixture(
		harness.jsm,
		fixtureManifest({ generation, topics: [topic] }),
	);
	await fixture.routes();
	const built = await Bun.build({
		entrypoints: [require.resolve("./support/node-dns-retirement.ts")],
		target: "node",
		format: "cjs",
		packages: "external",
	});
	expect(built.success).toBe(true);
	const child = Bun.spawn(["node", "-"], {
		timeout: 5000,
		env: {
			...process.env,
			FLUME_DNS_MODE: mode,
			FLUME_DNS_GENERATION: generation,
			FLUME_DNS_RECEIPTS: JSON.stringify(fixture.streams),
			FLUME_DNS_TEST_URL: url.href,
		},
		stdin: new Blob([await built.outputs[0].text()]),
		stdout: "inherit",
		stderr: "pipe",
	});
	const [status, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	expect(status, stderr).toBe(0);
	expect(dials).toBe(expectedDials);
	if (mode === "delayed-recovery" || mode === "temporary-dns") {
		const name = addressFor(topic, generation).stream.name;
		expect(
			(await harness.jsm.streams.getMessage(name, { seq: 1 }))?.data,
		).toEqual(Uint8Array.of(73));
		await harness.jsm.streams.delete(name);
	}
}
it.each(["initial", "native", "native-net", "managed"])(
	"bounds the %s dial when DNS remains physically outstanding",
	async (mode) => {
		await runDnsCase(mode, mode === "initial" ? 0 : 1);
	},
);
it("preserves the only managed start until prior DNS retires after the attempt budget", async () => {
	await runDnsCase("delayed-recovery", 2);
});

it("retires a failed initial JetStream API check and lets the same broker reconnect", async () => {
	await using harness = await NatsHarness.start();
	const proxy = await harness.proxy();
	const broker = new NatsStreamsBroker({
		nats: { servers: proxy.url, user: "shared", pass: "test" },
		transport: { settlement: { timeoutMs: 150 } },
	});
	const original = broker.lifetime;
	try {
		const withheld = proxy.dropRepliesAfter("$JS.API.INFO");
		const failure = broker.connect().then(
			() => undefined,
			(error: unknown) => error,
		);
		await withheld;
		expect(await failure).toBeInstanceOf(Error);
		expect(await original.terminal).toMatchObject({ status: "terminal" });
		await waitFor(() => proxy.activeConnections === 0);
		proxy.resume();

		await broker.connect();
		expect(broker.lifetime).not.toBe(original);
		expect(broker.lifetime.state.status).toBe("running");
		expect(proxy.activeConnections).toBe(1);
	} finally {
		proxy.resume();
		await broker.close();
	}
});

it("opens one managed connection after native temporary DNS failures exhaust the server", async () => {
	await runDnsCase("temporary-dns", 2);
});

it("closes the setup socket while JetStream's initial API response is withheld", async () => {
	await using harness = await NatsHarness.start();
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = new NatsStreamsBroker({
		nats: { servers: proxy.url, user: "shared", pass: "test", timeout: 300 },
		transport: { settlement: { timeoutMs: 2000 } },
	});
	const starting = broker.lifetime;
	const withheld = proxy.dropRepliesAfter("$JS.API.INFO");
	const opening = broker.connect().then(
		() => true,
		() => false,
	);
	try {
		await withheld;
		expect(proxy.activeConnections).toBe(1);
		const closing = broker.close().then(
			() => true,
			() => false,
		);
		await waitFor(() => proxy.activeConnections === 0, {
			timeout: 650,
			message: "initial API socket remained open after stop",
		});
		expect(await closing).toBe(true);
		expect(await opening).toBe(false);
		expect((await starting.terminal).status).toBe("stopped");
		proxy.resume();

		await broker.connect();
		expect(broker.lifetime).not.toBe(starting);
		expect(broker.lifetime.state.status).toBe("running");
		expect(dials).toBe(2);
	} finally {
		proxy.resume();
		proxy.sever();
		await opening;
		await broker.close().catch(() => {});
	}
});

it("discards an authenticated socket when the setup owner was already revoked at handoff", async () => {
	await using harness = await NatsHarness.start();
	const proxy = await harness.proxy();
	const options = resolveOptions({
		nats: { servers: proxy.url, user: "shared", pass: "test" },
	});
	const nc = await startDial(options.nats, new AbortController().signal, 1000)
		.result;
	try {
		const stopped = new Error("stopped after handshake");
		await expect(
			NatsSession.open(nc, options, harness.probe, AbortSignal.abort(stopped)),
		).rejects.toBe(stopped);
		expect(nc.isClosed()).toBe(true);
		await waitFor(() => proxy.activeConnections === 0);
	} finally {
		await closeConnection(nc);
	}
});
