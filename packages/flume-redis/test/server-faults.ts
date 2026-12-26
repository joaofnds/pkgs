import { Clock } from "@joaofnds/flume";
import { pollUntil, rejectionOf } from "@joaofnds/flume-test-support";

import { isErrorCode } from "../src/reply-codes";
import { RedisClient } from "./support/redis-client";
import { serverConfig } from "./support/server-config";

export interface ServerFault extends AsyncDisposable {
	end(): Promise<void>;
}

const FILLER_KEYS = 1_000;

function fault(undo: AsyncDisposableStack): ServerFault {
	return {
		end: () => undo.disposeAsync(),
		[Symbol.asyncDispose]: () => undo.disposeAsync(),
	};
}

export class ServerFaults {
	constructor(
		private readonly inspector: RedisClient,
		private readonly clock: Clock,
	) {}

	async busyScript(): Promise<ServerFault> {
		await using starting = new AsyncDisposableStack();
		const scripting = starting.adopt(this.duplicate(), (client) =>
			client.destroy(),
		);

		await scripting.connect();
		starting.use(
			await serverConfig(this.inspector, { "busy-reply-threshold": "100" }),
		);

		const running = rejectionOf(
			scripting.eval("while true do end", { keys: [], arguments: [] }),
		);

		starting.defer(async () => {
			await this.inspector.sendCommand(["SCRIPT", "KILL"]);
			await running;
		});
		await this.answering("BUSY");

		return fault(starting.move());
	}

	async slowReload(
		filled: () => Promise<void> = async () => {},
	): Promise<ServerFault> {
		await using starting = new AsyncDisposableStack();
		const reloading = starting.adopt(this.duplicate(), (client) =>
			client.destroy(),
		);
		const filler = Array.from(
			{ length: FILLER_KEYS },
			(_, i) => `flume:filler:${i}`,
		);

		await reloading.connect();
		starting.defer(async () => {
			await this.inspector.del(filler);
		});
		await this.inspector.mSet(
			filler.map((key): [string, string] => [key, "x".repeat(512)]),
		);
		await filled();
		starting.use(
			await serverConfig(this.inspector, {
				"key-load-delay": "1000",
				"loading-process-events-interval-bytes": "1024",
			}),
		);

		const reload = reloading.sendCommand(["DEBUG", "RELOAD"]);

		starting.defer(async () => {
			await reload;
		});
		await this.answering("LOADING");

		return fault(starting.move());
	}

	async replicaOfMissingPrimary(): Promise<ServerFault> {
		await using starting = new AsyncDisposableStack();

		starting.use(
			await serverConfig(this.inspector, { "replica-serve-stale-data": "no" }),
		);
		starting.defer(async () => {
			await this.inspector.sendCommand(["REPLICAOF", "NO", "ONE"]);
		});
		await this.inspector.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
		await this.answering("MASTERDOWN");

		return fault(starting.move());
	}

	async overMaxmemory(): Promise<ServerFault> {
		await using starting = new AsyncDisposableStack();

		starting.use(
			await serverConfig(this.inspector, {
				maxmemory: "1",
				"maxmemory-policy": "noeviction",
			}),
		);
		await pollUntil(
			"the server refuses a write with OOM",
			() =>
				this.inspector.set("flume:fault-probe", "x").then(
					() => false,
					(error) => isErrorCode(error, "OOM"),
				),
			5_000,
			this.clock,
		);

		return fault(starting.move());
	}

	private duplicate(): RedisClient {
		const client = this.inspector.duplicate();

		client.on("error", () => {});

		return client;
	}

	private async answering(code: string): Promise<void> {
		await pollUntil(
			`the server answers ${code}`,
			() =>
				this.inspector.exists("flume:fault-probe").then(
					() => false,
					(error) => isErrorCode(error, code),
				),
			5_000,
			this.clock,
		);
	}
}
