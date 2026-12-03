import { describe, expect, it } from "bun:test";
import { EventEmitter, once } from "node:events";
import { Socket } from "node:net";
import { ReadyDeadlineError } from "./ready-deadline-error";
import { RedisSockets } from "./redis-sockets";
import { FakeTimer } from "./test-support/fake-timer";

const CONNECT_TIMEOUT_MS = 200;

describe("RedisSockets", () => {
	it("closes a connection that is not ready within its connect timeout", async () => {
		const timer = new FakeTimer();
		const socket = dial(timer, new NativeClient(false));
		const failure = once(socket, "error");

		timer.advance(CONNECT_TIMEOUT_MS);

		expect(await failure).toEqual([new ReadyDeadlineError(CONNECT_TIMEOUT_MS)]);
	});

	it("leaves a ready connection open past its connect timeout", () => {
		const timer = new FakeTimer();
		const socket = dial(timer, new NativeClient(true));

		timer.advance(CONNECT_TIMEOUT_MS * 10);

		expect(socket.destroyed).toBe(false);
		socket.destroy();
	});
});

class NativeClient extends EventEmitter {
	constructor(readonly isReady: boolean) {
		super();
	}

	destroy(): void {}
}

function dial(timer: FakeTimer, client: NativeClient): Socket {
	const sockets = new RedisSockets(timer);
	sockets.watch(client);
	const { socket: options } = sockets.options({
		socket: { connectTimeout: CONNECT_TIMEOUT_MS },
	});
	if (
		!options ||
		!("construct" in options) ||
		typeof options.construct !== "function"
	)
		throw new Error(
			"RedisSockets captures a socket through its construct hook",
		);

	const socket = new Socket();
	options.construct.call(socket, () => {});
	return socket;
}
