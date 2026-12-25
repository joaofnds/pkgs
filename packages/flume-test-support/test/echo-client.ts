import { once } from "node:events";
import net from "node:net";

export class EchoClient implements Disposable {
	readonly ended: Promise<void>;
	readonly closed: Promise<void>;
	private failure?: Error;

	private constructor(private readonly socket: net.Socket) {
		socket.on("error", (failure) => {
			this.failure = failure;
		});
		this.ended = new Promise((resolve) => socket.on("end", () => resolve()));
		this.closed = new Promise((resolve) => socket.on("close", () => resolve()));
	}

	static async connect(url: string): Promise<EchoClient> {
		const { hostname, port } = new URL(url);
		const socket = net.connect(Number(port), hostname);

		await once(socket, "connect");

		return new EchoClient(socket);
	}

	async echo(text: string): Promise<string> {
		const echoed = await this.echoBytes(Buffer.from(text));
		return echoed.toString();
	}

	async echoBytes(bytes: Buffer): Promise<Buffer> {
		const reply = new Promise<Buffer>((resolve) =>
			this.socket.once("data", resolve),
		);
		const closed = this.closed.then(() => {
			throw new Error("connection closed before the echo", {
				cause: this.failure,
			});
		});

		this.socket.write(bytes);

		return Promise.race([reply, closed]);
	}

	send(text: string): void {
		this.socket.write(text);
	}

	sendLast(text: string): void {
		this.socket.end(text);
	}

	destroy(): void {
		this.socket.destroy();
	}

	[Symbol.dispose](): void {
		this.destroy();
	}
}
