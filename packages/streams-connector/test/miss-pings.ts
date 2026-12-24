import { jest } from "bun:test";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { FakeApp } from "./fake-app";

const COMMAND_TIMEOUT_MS = 5000;

/** Lets one ping on each connection of `app` go unanswered until its deadline. */
export async function missPings({
	app,
	proxy,
	pingInterval,
}: {
	app: FakeApp;
	proxy: FaultProxy;
	pingInterval: number;
}) {
	const pinged = proxy.stallOn("PING");
	jest.advanceTimersByTime(pingInterval);
	await pinged;
	jest.advanceTimersByTime(COMMAND_TIMEOUT_MS + app.options.stream.readTimeout);

	proxy.resume();
	await app.emit("answered again");
}
