import net from "node:net";

/** Sends back what each connection sends it. */
export class EchoServer {
	private constructor(
		private readonly server: net.Server,
		readonly received: () => number,
		readonly accepted: () => number,
	) {}

	static async start(): Promise<EchoServer> {
		let bytes = 0;
		let connections = 0;
		const server = net.createServer((socket) => {
			connections += 1;
			socket.on("data", (chunk) => {
				bytes += chunk.length;
			});
			socket.on("error", () => {});
			socket.pipe(socket);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		return new EchoServer(
			server,
			() => bytes,
			() => connections,
		);
	}

	get url(): string {
		const address = this.server.address();
		if (address === null || typeof address === "string") {
			throw new Error("echo server is not listening");
		}
		return `echo://127.0.0.1:${address.port}`;
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}
}
