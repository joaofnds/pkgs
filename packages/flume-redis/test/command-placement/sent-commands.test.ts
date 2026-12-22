import { describe, expect, it } from "bun:test";
import { SentCommands } from "./sent-commands";

function line(address: string, ...args: string[]): string {
	return `1796648251.579503 [0 ${address}] ${args.map((arg) => `"${arg}"`).join(" ")}`;
}

function handshake(
	address: string,
	{ name }: { readonly name?: string } = {},
): string[] {
	const named =
		name === undefined ? [] : [line(address, "CLIENT", "SETNAME", name)];
	return [
		...named,
		line(address, "CLIENT", "SETINFO", "LIB-VER", "6.3.1"),
		line(address, "CLIENT", "SETINFO", "LIB-NAME", "node-redis"),
	];
}

describe(SentCommands, () => {
	it("names each command by the connection its handshake named", () => {
		const sent = new SentCommands();
		for (const shake of handshake("10.0.0.1:5000", {
			name: "flume:a1:control",
		}))
			sent.read(shake);

		const command = sent.read(line("10.0.0.1:5000", "TIME"));

		expect(command).toEqual({
			connection: "flume:a1:control",
			signature: "TIME",
		});
	});

	it.each([
		[["XADD", "flume:{orders}:stream", "*", "body", "x"], "XADD stream *"],
		[
			[
				"XADD",
				"flume:{orders}:park:ns:billing",
				"MAXLEN",
				"=",
				"0",
				"0-1",
				"flume",
				"declared",
			],
			"XADD park 0-1",
		],
		[
			[
				"XCLAIM",
				"flume:{orders}:stream",
				"ns:billing",
				"c",
				"0",
				"1-0",
				"IDLE",
				"5",
				"JUSTID",
			],
			"XCLAIM stream JUSTID",
		],
		[
			[
				"XCLAIM",
				"flume:{orders}:redrive:ns:billing",
				"ns:billing",
				"c",
				"30000",
				"1-0",
			],
			"XCLAIM redrive",
		],
		[
			["XPENDING", "flume:{orders}:stream", "ns:billing"],
			"XPENDING stream summary",
		],
		[
			[
				"XPENDING",
				"flume:{orders}:stream",
				"ns:billing",
				"IDLE",
				"30000",
				"-",
				"+",
				"10",
			],
			"XPENDING stream IDLE",
		],
		[
			["XPENDING", "flume:{orders}:stream", "ns:billing", "1-0", "1-0", "1"],
			"XPENDING stream range",
		],
		[
			["SET", "flume:{orders}:sweep", "a1", "NX", "PX", "60000"],
			"SET sweep NX",
		],
		[
			["XGROUP", "CREATE", "flume:{orders}:stream", "ns:billing", "$"],
			"XGROUP CREATE stream",
		],
		[["INFO", "memory", "persistence"], "INFO MEMORY"],
		[
			[
				"UNLINK",
				"flume:{orders}:park:ns:billing",
				"flume:{orders}:redrive:ns:billing",
			],
			"UNLINK park",
		],
	])("signs %p as %p", (args, signature) => {
		const sent = new SentCommands();

		const command = sent.read(line("10.0.0.1:5000", ...args));

		expect(command.signature).toBe(signature);
	});

	it("leaves a command unnamed when a connection whose handshake named none reuses the address", () => {
		const sent = new SentCommands();
		for (const shake of handshake("10.0.0.1:5000", {
			name: "flume:a1:control",
		}))
			sent.read(shake);
		for (const shake of handshake("10.0.0.1:5000")) sent.read(shake);

		const command = sent.read(line("10.0.0.1:5000", "TIME"));

		expect(command.connection).toBe("");
	});

	it("names a connection whose handshake sends other commands between its name and its library version", () => {
		const sent = new SentCommands();
		const address = "10.0.0.1:5000";
		sent.read(line(address, "CLIENT", "SETNAME", "flume:a1:control"));
		sent.read(line(address, "SELECT", "1"));
		sent.read(line(address, "CLIENT", "SETINFO", "LIB-VER", "6.3.1"));

		const command = sent.read(line(address, "TIME"));

		expect(command.connection).toBe("flume:a1:control");
	});

	describe("when a connection runs a transaction", () => {
		it("signs what it sends under a WATCH as watched and what MULTI queues as queued", () => {
			const sent = new SentCommands();
			const address = "10.0.0.1:5000";

			const signatures = [
				line(address, "WATCH", "flume:{orders}:park:ns:billing"),
				line(address, "TYPE", "flume:{orders}:park:ns:billing"),
				line(address, "MULTI"),
				line(
					address,
					"XADD",
					"flume:{orders}:park:ns:billing",
					"*",
					"body",
					"x",
				),
				line(address, "EXEC"),
				line(address, "UNWATCH"),
			].map((sentLine) => sent.read(sentLine).signature);

			expect(signatures).toEqual([
				"WATCH park",
				"watched TYPE park",
				"watched MULTI",
				"queued XADD park *",
				"queued EXEC",
				"UNWATCH",
			]);
		});

		it("signs a command after UNWATCH as sent outside a transaction", () => {
			const sent = new SentCommands();
			const address = "10.0.0.1:5000";
			sent.read(line(address, "WATCH", "flume:{orders}:topic"));
			sent.read(line(address, "UNWATCH"));

			const command = sent.read(line(address, "GET", "flume:{orders}:topic"));

			expect(command.signature).toBe("GET topic");
		});

		it("signs what a new connection on the address of one closed inside a transaction sends as sent outside it", () => {
			const sent = new SentCommands();
			const address = "10.0.0.1:5000";
			for (const shake of handshake(address, { name: "flume:a1:transaction" }))
				sent.read(shake);
			sent.read(line(address, "WATCH", "flume:{orders}:park:ns:billing"));

			const signatures = [
				...handshake(address, { name: "flume:b2:control" }),
				line(address, "TIME"),
			].map((sentLine) => sent.read(sentLine).signature);

			expect(signatures).toEqual([
				"CLIENT SETNAME",
				"CLIENT SETINFO",
				"CLIENT SETINFO",
				"TIME",
			]);
		});
	});
});
