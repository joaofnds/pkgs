import { Clock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { isErrorCode } from "../src/redis-connection";

type Client = ReturnType<typeof createClient>;

export interface ServerFault extends AsyncDisposable {
	end(): Promise<void>;
}

const FILLER_KEYS = 1_000;

function fault(end: () => Promise<void>): ServerFault {
	let ending: Promise<void> | undefined;
	const once = () => {
		ending ??= end();
		return ending;
	};

	return { end: once, [Symbol.asyncDispose]: once };
}

export class ServerFaults {
	constructor(
		private readonly inspector: Client,
		private readonly clock: Clock,
	) {}

	async busyScript(): Promise<ServerFault> {
		const scripting = await this.connectedDuplicate();
		const previous = await this.inspector.configGet("busy-reply-threshold");

		await this.inspector.configSet("busy-reply-threshold", "100");
		const running = scripting
			.eval("while true do end", { keys: [], arguments: [] })
			.catch(() => {});

		await this.answering("BUSY");

		return fault(async () => {
			await this.inspector.sendCommand(["SCRIPT", "KILL"]);
			await running;
			await this.inspector.configSet(previous);
			scripting.destroy();
		});
	}

	/** `filled` runs once the dataset holds the keys the reload loads slowly, and before the reload starts. */
	async slowReload(
		filled: () => Promise<void> = async () => {},
	): Promise<ServerFault> {
		const reloading = await this.connectedDuplicate();
		const filler = Array.from(
			{ length: FILLER_KEYS },
			(_, i) => `flume:filler:${i}`,
		);

		await this.inspector.mSet(
			filler.map((key): [string, string] => [key, "x".repeat(512)]),
		);
		await filled();
		const previous = await this.inspector.configGet([
			"key-load-delay",
			"loading-process-events-interval-bytes",
		]);

		await this.inspector.configSet({
			"key-load-delay": "1000",
			"loading-process-events-interval-bytes": "1024",
		});
		const reload = reloading.sendCommand(["DEBUG", "RELOAD"]);

		await this.answering("LOADING");

		return fault(async () => {
			await reload;
			await this.inspector.configSet(previous);
			await this.inspector.del(filler);
			reloading.destroy();
		});
	}

	async replicaOfMissingPrimary(): Promise<ServerFault> {
		const previous = await this.inspector.configGet("replica-serve-stale-data");

		await this.inspector.configSet("replica-serve-stale-data", "no");
		await this.inspector.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
		await this.answering("MASTERDOWN");

		return fault(async () => {
			await this.inspector.sendCommand(["REPLICAOF", "NO", "ONE"]);
			await this.inspector.configSet(previous);
		});
	}

	async overMaxmemory(): Promise<ServerFault> {
		const previous = await this.inspector.configGet([
			"maxmemory",
			"maxmemory-policy",
		]);

		await this.inspector.configSet({
			maxmemory: "1",
			"maxmemory-policy": "noeviction",
		});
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

		return fault(async () => {
			await this.inspector.configSet(previous);
		});
	}

	private async connectedDuplicate(): Promise<Client> {
		const client = this.inspector.duplicate();

		client.on("error", () => {});
		await client.connect();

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
