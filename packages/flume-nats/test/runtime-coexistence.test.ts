import { expect, it, spyOn } from "bun:test";
import { InvalidFlumeConfigurationError, Topic } from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { wsconnect } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { NatsStreamsBroker } from "../src";
import { NatsHarness } from "./support/nats-harness";
import { ReloadableNats } from "./support/reloadable-nats";

it("reconnects one of two Flume clients while stock TCP and WebSocket clients remain active", async () => {
	await using server = await ReloadableNats.start({ websocket: true });
	await using harness = await NatsHarness.start("shared", {}, server.url);
	const proxy = await harness.proxy();
	const topic = new Topic(uniqueTopic());
	await harness.provision({ topics: [topic] });
	const [first, second] = await Promise.all([
		harness.startBroker({
			servers: proxy.url,
			reconnectTimeWait: 250,
			reconnectJitter: 1,
		}),
		harness.startBroker(),
	]);
	await using tcp = await connect({
		servers: server.url,
		user: "shared",
		pass: "test",
	});
	await using ws = await wsconnect({
		servers: server.websocketUrl,
		user: "shared",
		pass: "test",
	});
	const received = Promise.withResolvers<string>();
	ws.subscribe("control", {
		max: 1,
		callback: (_err, msg) => received.resolve(msg.string()),
	});
	await ws.flush();
	proxy.sever();
	await waitFor(() => harness.probe.reconnectedCount > 0);

	await Promise.all([
		first.publish(topic, Uint8Array.of(1)),
		second.publish(topic, Uint8Array.of(2)),
	]);
	tcp.publish("control", "alive");
	expect(await received.promise).toBe("alive");
});

it("refuses a frame beyond the server's advertised max_payload before sending", async () => {
	await using server = await ReloadableNats.start({ maxPayload: 4096 });
	await using harness = await NatsHarness.start("shared", {}, server.url);
	const broker = await harness.startBroker();
	const topic = new Topic(uniqueTopic());
	await expect(
		broker.publish(topic, new Uint8Array(4096)),
	).rejects.toMatchObject({ outcome: "refused" });
	expect((await harness.jsm.getAccountInfo()).streams).toBe(0);
});

it("refuses native wire debugging before dial or credential logging", () => {
	const output = spyOn(console, "info").mockImplementation(() => {});
	try {
		expect(
			() =>
				new NatsStreamsBroker({
					nats: {
						servers: "nats://127.0.0.1:1",
						debug: true,
						user: "wire-user",
						pass: "wire-secret",
					},
				}),
		).toThrow("nats.debug");
		expect(output).not.toHaveBeenCalled();
	} finally {
		output.mockRestore();
	}
});

it("omits credentials from malformed server-address failures and lifetime observations", async () => {
	const broker = new NatsStreamsBroker({
		nats: { servers: "nats://secret-user:secret-pass@127.0.0.1:bad" },
	});
	const outcome = broker.lifetime.terminal;
	const cause = await broker.connect().then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(cause).toBeInstanceOf(InvalidFlumeConfigurationError);
	expect(cause).not.toHaveProperty("input");
	expect(cause).not.toHaveProperty("cause");
	expect(JSON.stringify([cause, await outcome])).not.toContain("secret-");
	await broker.close();
});
