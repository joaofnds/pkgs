import assert from "node:assert/strict";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { PublishWindow } from "@joaofnds/flume";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { closeConnection, socketOf, startDial } from "../../src/nats-dial";
import { NatsRequests } from "../../src/nats-requests";

import { NATS_URL } from "./endpoint";

async function observe() {
	const name = `wire_${crypto.randomUUID().replaceAll("-", "")}`;
	const options = {
		servers: process.env.FLUME_TEST_NATS_URL ?? NATS_URL,
		user: "shared",
		pass: "test",
		tls: process.env.FLUME_TEST_CA_FILE
			? { caFile: process.env.FLUME_TEST_CA_FILE }
			: undefined,
	};
	const adminConnection = await connect(options);
	try {
		const admin = await jetstreamManager(adminConnection);
		await admin.streams.add({ name, subjects: [name] });
		try {
			const nc = await startDial(options, new AbortController().signal, 1000)
				.result;
			try {
				const socket = socketOf(nc);
				assert(socket instanceof Socket);
				assert.equal(socket instanceof TLSSocket, !!options.tls);
				const client = jetstream(nc);
				const requests = new NatsRequests(nc, 1);
				const window = new PublishWindow({ maxCount: 2, timeoutMs: 100 });
				const payload = new Uint8Array(1024);
				const before = nc.protocol.pongs.length;
				socket.cork();

				const offer = () => {
					const permit = window.transport(2 * payload.length);
					return requests.run(
						() =>
							client.publish(name, payload, { timeout: permit.remainingMs() }),
						permit.release,
					);
				};
				const timedOut = Promise.all(
					[offer(), offer()].map((result) =>
						assert.rejects(result, { name: "TimeoutError" }),
					),
				);
				await Promise.resolve();
				assert.equal(nc.protocol.pongs.length, before);
				assert.equal(nc.protocol.muxSubscriptions.reqs.size, 2);
				await timedOut;
				assert.equal(nc.protocol.pongs.length, before + 1);

				assert.equal(nc.protocol.outbound.size(), 0);
				assert.equal(nc.protocol.muxSubscriptions.reqs.size, 0);
				assert(socket.writableLength >= 1024);
				assert.equal(window.snapshot().count, 2);
				assert.throws(() => window.transport(1024), {
					name: "PublishAdmissionError",
				});
				assert.equal((await admin.streams.info(name)).state.messages, 0);
				const retainedAtDeadline = socket.writableLength;

				await closeConnection(nc);
				const retainedAtPublicClose = socket.writableLength;
				await requests.drain();
				assert.equal(socket.writableLength, 0);
				assert.equal(window.snapshot().count, 0);
				assert.equal((await admin.streams.info(name)).state.messages, 0);
				return { retainedAtDeadline, retainedAtPublicClose };
			} finally {
				await closeConnection(nc);
			}
		} finally {
			await admin.streams.delete(name);
		}
	} finally {
		await adminConnection.close();
	}
}

void observe().then(
	(observed) => console.log(JSON.stringify(observed)),
	(cause) => {
		console.error(cause);
		process.exitCode = 1;
	},
);
