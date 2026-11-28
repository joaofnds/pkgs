import { expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { waitFor } from "@joaofnds/flume-tck";
import { testCommandLane } from "./support/command-lane";
import { REDIS_URL } from "./support/harness";

it("retires bytes on the authenticated TLS socket before recovering the Redis lane", async () => {
	const directory = await mkdtemp(join(tmpdir(), "flume-redis-tls-"));
	try {
		const key = join(directory, "key.pem");
		const cert = join(directory, "cert.pem");
		await promisify(execFile)("openssl", [
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-sha256",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost",
			"-keyout",
			key,
			"-out",
			cert,
		]);
		const ca = await readFile(cert);
		const upstream = new URL(REDIS_URL);
		await using server = createServer(
			{ cert: ca, key: await readFile(key) },
			(downstream) => {
				const redis = connect(Number(upstream.port), upstream.hostname);
				downstream.on("error", () => redis.destroy());
				redis.on("error", () => downstream.destroy());
				downstream.on("close", () => redis.destroy());
				redis.on("close", () => downstream.destroy());
				downstream.pipe(redis).pipe(downstream);
			},
		);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("TLS fixture did not bind");
		const lane = testCommandLane(
			{
				socket: {
					host: "127.0.0.1",
					port: address.port,
					tls: true,
					servername: "localhost",
					ca,
				},
			},
			1,
			300,
		);
		try {
			await lane.open(new AbortController().signal);
			const physical = lane.sockets.current();
			if (!(physical?.socket instanceof TLSSocket))
				throw new Error("missing Redis TLS socket");
			expect(physical.socket.authorized).toBe(true);
			expect(await lane.run((writer) => writer.ping())).toBe("PONG");
			physical.socket.cork();
			const pending = lane
				.run((writer) => writer.echo(Buffer.alloc(80 * 1024)))
				.catch((cause: unknown) => cause);
			await waitFor(() => physical.socket.writableLength >= 80 * 1024);

			expect(await pending).toBeInstanceOf(Error);
			await physical.closed;

			expect(physical.socket.writableLength).toBe(0);
			await waitFor(() => lane.client.isReady);
			await lane.registration.verify();
			expect(await lane.run((writer) => writer.ping())).toBe("PONG");
			expect(lane.sockets.current()?.socket).not.toBe(physical.socket);
			expect(lane.client._getQueue().pendingCount).toBe(0);
		} finally {
			await lane.close();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
