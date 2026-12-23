import { IsolatedServers, Service } from "./options.ts";

const PORTS: Readonly<Record<Service, number>> = { redis: 6379, nats: 4222 };
const LOOPBACK_ADDRESS = /^127\.0\.0\.1:\d+$/;
const UP_TIMEOUT_MS = 120_000;
const DOWN_TIMEOUT_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 5_000;

/** The repository's Docker Compose services, as one run sees them. */
export class ComposeServices {
	constructor(
		private readonly env: NodeJS.ProcessEnv,
		private readonly isolated?: IsolatedServers,
	) {}

	up(): Bun.Subprocess {
		const scale = this.isolated
			? [`--scale=${this.isolated.service}=${this.isolated.count}`]
			: [];

		return this.compose(
			["up", "-d", "--wait", "--wait-timeout", "60", ...scale],
			UP_TIMEOUT_MS,
		);
	}

	/** Isolated servers leave no volume behind, since only their run could read it. */
	down(): Bun.Subprocess {
		return this.compose(
			["down", ...(this.isolated ? ["--volumes"] : [])],
			DOWN_TIMEOUT_MS,
		);
	}

	urls({ service, count }: IsolatedServers): Promise<readonly string[]> {
		return Promise.all(
			Array.from({ length: count }, (_, i) =>
				this.publishedUrl(service, i + 1),
			),
		);
	}

	private async publishedUrl(service: Service, index: number): Promise<string> {
		const lookup = Bun.spawn(
			[
				"docker",
				"compose",
				"port",
				`--index=${index}`,
				service,
				String(PORTS[service]),
			],
			{
				env: this.env,
				stdout: "pipe",
				stderr: "inherit",
				timeout: LOOKUP_TIMEOUT_MS,
			},
		);
		const [output, status] = await Promise.all([
			new Response(lookup.stdout).text(),
			lookup.exited,
		]);
		const address = output.trim();
		if (status !== 0 || !LOOPBACK_ADDRESS.test(address))
			throw new Error("Each isolated server must publish one loopback port");

		return `${service}://${address}`;
	}

	private compose(args: readonly string[], timeout: number): Bun.Subprocess {
		return Bun.spawn(["docker", "compose", ...args], {
			env: this.env,
			stdout: "inherit",
			stderr: "inherit",
			timeout,
			killSignal: "SIGKILL",
		});
	}
}
