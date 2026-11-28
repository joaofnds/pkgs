import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { resolveOptions } from "../../src/options";
import { testCommandLane } from "./command-lane";
import { disconnectedOptions } from "./harness";

async function main() {
	const [policy, closeAt, host] = process.argv.slice(1);
	const redis = new URL("redis://127.0.0.1:6381");
	let accepts = 0;
	let resolutions = 0;
	const peers = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		accepts++;
		peers.add(socket);
		socket.on("close", () => peers.delete(socket));
		socket.on("error", () => {});
		if (accepts > 1) {
			socket.destroy();
			return;
		}
		const upstream = net.connect(Number(redis.port), redis.hostname);
		socket.on("close", () => upstream.destroy());
		upstream.on("error", () => socket.destroy());
		upstream.pipe(socket).pipe(upstream);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as net.AddressInfo;
	const lane = testCommandLane(
		resolveOptions({
			...disconnectedOptions(),
			redis: {
				socket: {
					host,
					port,
					lookup(_host, options, done) {
						resolutions++;
						if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
						else done(null, "127.0.0.1", 4);
					},
					reconnectStrategy: policy === "inherited" ? undefined : () => 600,
				},
			},
		}).redis,
		1,
		1000,
	);
	try {
		await lane.open(new AbortController().signal);
		assert.equal(await lane.run((w) => w.ping()), "PONG");
		const done = Promise.withResolvers<void>();
		let errors = 0;
		let before: number[] = [];
		let timersBefore = 0;
		const close = () => {
			before = [accepts, resolutions];
			timersBefore = process
				.getActiveResourcesInfo()
				.filter((r) => r === "Timeout").length;
			done.resolve(lane.close());
		};
		lane.client.on("error", () => {
			errors++;
			if (closeAt === "first-error" && errors === 1) close();
			if (closeAt === "armed" && errors === 2) setImmediate(close);
			if (closeAt === "failed-dial-error" && errors === 2) close();
		});
		if (closeAt === "eager-event") lane.client.once("reconnecting", close);
		for (const peer of peers) peer.destroy();
		await done.promise;
		await nextTurn();
		const timersAfter = process
			.getActiveResourcesInfo()
			.filter((r) => r === "Timeout").length;
		assert.deepEqual([accepts, resolutions], before);
		assert.equal(timersAfter, 0);
		if (closeAt === "armed") assert(timersBefore > 0);
		if (closeAt === "failed-dial-error") assert.equal(timersBefore, 0);
		console.log(
			JSON.stringify({ policy, closeAt, before, timersBefore, timersAfter }),
		);
	} finally {
		await lane.close();
		for (const peer of peers) peer.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}
void main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
