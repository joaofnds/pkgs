import net from "node:net";

/** One connection to an `EchoServer`, or to a proxy in front of one. */
export class EchoClient {
	readonly closed: Promise<void>;
	private didConnect = false;

	private constructor(private readonly socket: net.Socket) {
		socket.on("error", () => {});
		socket.on("connect", () => {
			this.didConnect = true;
		});
		this.closed = new Promise((resolve) => socket.on("close", () => resolve()));
	}

	static async connect(url: string): Promise<EchoClient> {
		const { hostname, port } = new URL(url);
		const client = new EchoClient(net.connect(Number(port), hostname));
		await Promise.race([
			new Promise((resolve) => client.socket.once("connect", resolve)),
			client.closed,
		]);
		return client;
	}

	get connected(): boolean {
		return this.didConnect;
	}

	async echo(text: string): Promise<string> {
		return (await this.echoBytes(Buffer.from(text))).toString();
	}

	async echoBytes(bytes: Buffer): Promise<Buffer> {
		const reply = new Promise<Buffer>((resolve) =>
			this.socket.once("data", resolve),
		);
		const closed = this.closed.then(() => {
			throw new Error("connection closed before the echo");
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
}
