import { RedisClientOptions } from "redis";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import { withRedisDeadline } from "./redis-deadline";
import { drift, RedisTopologyClient } from "./redis-registration";
import { systemTimer } from "./system-timer";

/** Every command, including buffered writes, runs only on the physical process identified
 * by runId. Implementations must verify that identity on their command socket before
 * first use, bound every call by a deadline, and reject outstanding and subsequent commands
 * when that socket is lost. An unconfirmed write may have reached the enrolled process. */
export interface RedisPressureSession extends RedisTopologyClient {
	readonly runId: string;
}

type ConnectionOptions = Pick<
	RedisClientOptions,
	"url" | "username" | "password"
> & {
	readonly socket?: RedisClientOptions["socket"] & {
		reconnectStrategy?: false;
	};
	readonly disableOfflineQueue?: true;
	/** Per command including initial registration. Defaults to 5000 ms (100 through 10000). */
	readonly timeoutMs?: number;
};

const maximumRequests = 16;

/** A process-bound administrative connection. First use opens the socket. */
export class RedisPressureConnection
	implements RedisPressureSession, AsyncDisposable
{
	readonly #lane: RedisCommandLane;
	private readonly timeoutMs: number;
	readonly #runId: string;
	private readonly closed = new AbortController();
	private ready?: Promise<void>;
	private inFlight = 0;

	constructor(runId: string, options: ConnectionOptions) {
		if (!/^[a-f0-9]{40}$/.test(runId)) throw drift("pressure endpoint run ID");
		if (
			(options.disableOfflineQueue !== undefined &&
				options.disableOfflineQueue !== true) ||
			(options.socket?.reconnectStrategy !== undefined &&
				options.socket.reconnectStrategy !== false)
		)
			throw drift("pressure session reconnect or offline queue");

		this.timeoutMs = options.timeoutMs === undefined ? 5000 : options.timeoutMs;
		if (
			!Number.isSafeInteger(this.timeoutMs) ||
			this.timeoutMs < 100 ||
			this.timeoutMs > 10_000
		)
			throw drift("pressure session timeout (100 through 10000 ms)");

		this.#runId = runId;
		this.#lane = new RedisCommandLane(
			{
				url: options.url,
				username: options.username,
				password: options.password,
				socket: { ...options.socket, reconnectStrategy: false },
				maintNotifications: "disabled",
			},
			maximumRequests,
			this.timeoutMs,
			async (client) => {
				const info = await client.sendCommand(["INFO", "server"]);
				if (
					typeof info !== "string" ||
					!info.split("\r\n").includes(`run_id:${runId}`)
				)
					throw drift("physical pressure endpoint run ID");
			},
			systemTimer,
		);
	}

	get runId(): string {
		return this.#runId;
	}

	async sendCommand(args: string[]): Promise<unknown> {
		this.closed.signal.throwIfAborted();
		if (this.inFlight >= maximumRequests)
			throw new RedisCommandRefused(
				"Redis pressure session reached its request limit",
			);

		this.inFlight++;
		const release = () => {
			this.inFlight--;
		};
		const deadline = performance.now() + this.timeoutMs;
		this.ready ??= withRedisDeadline(
			systemTimer,
			"Redis pressure registration deadline elapsed",
			this.timeoutMs,
			[this.closed.signal],
			(signal) => this.#lane.open(signal),
		);

		try {
			await this.ready;
		} catch (cause) {
			release();
			throw cause;
		}

		return this.#lane.execute(
			deadline,
			(client) => client.sendCommand(args),
			release,
		);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.closed.abort();
		await this.#lane.close();
	}
}
