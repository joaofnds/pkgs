import net from "node:net";

export class EchoServer {
	private bytes = 0;
	private connections = 0;
	private readonly server = net.createServer((socket) => this.echo(socket));

	static async start(): Promise<EchoServer> {
		const echo = new EchoServer();

		await new Promise<void>((resolve) =>
			echo.server.listen(0, "127.0.0.1", resolve),
		);

		return echo;
	}

	get url(): string {
		const address = this.server.address();
		if (address === null || typeof address === "string") {
			throw new Error("echo server is not listening");
		}

		return `echo://127.0.0.1:${address.port}`;
	}

	received(): number {
		return this.bytes;
	}

	accepted(): number {
		return this.connections;
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private echo(socket: net.Socket): void {
		this.connections += 1;
		socket.on("data", (chunk) => {
			this.bytes += chunk.length;
		});
		socket.on("error", () => {});
		socket.pipe(socket);
	}
}
