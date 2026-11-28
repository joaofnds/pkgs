import { RedisCommandRefused } from "./redis-command-refused";
import { RedisTopologyClient } from "./redis-registration";
import { RedisSocket, RedisSockets } from "./redis-sockets";

interface Client {
	readonly isReady: boolean;
	sendCommand(
		args: string[],
		options?: { abortSignal?: AbortSignal },
	): Promise<unknown>;
}

/** A registration proves one native socket. SDK client instances survive reconnects. */
export class RedisSocketRegistration {
	private inspected?: { socket: RedisSocket; result: Promise<void> };
	private approved?: RedisSocket;
	constructor(
		private readonly client: Client,
		private readonly sockets: RedisSockets,
		private readonly inspect: (client: RedisTopologyClient) => Promise<unknown>,
	) {}
	current(): RedisSocket | undefined {
		const physical = this.sockets.current();
		return this.client.isReady &&
			physical &&
			!physical.signal.aborted &&
			!physical.socket.destroyed &&
			physical === this.approved
			? physical
			: undefined;
	}
	get signal(): AbortSignal {
		const current = this.current();
		if (!current) throw new RedisCommandRefused("Redis socket unverified");
		return current.signal;
	}
	verify(signal?: AbortSignal): Promise<void> {
		const socket = this.sockets.current();
		if (!socket) throw new RedisCommandRefused("Redis socket unavailable");
		const requireCandidate = () => {
			signal?.throwIfAborted();
			if (
				!this.client.isReady ||
				socket.signal.aborted ||
				socket.socket.destroyed ||
				socket !== this.sockets.current()
			)
				throw new RedisCommandRefused(
					"Redis socket changed during registration",
				);
		};
		requireCandidate();
		if (this.inspected?.socket === socket) return this.inspected.result;
		const result = this.inspect({
			sendCommand: (args) => {
				requireCandidate();
				return this.client.sendCommand(args, { abortSignal: signal });
			},
		}).then(() => {
			requireCandidate();
			this.approved = socket;
		});
		this.inspected = { socket, result };
		return result;
	}
}
