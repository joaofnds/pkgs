import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Clock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { connect } from "@nats-io/transport-node";
import { UnlabelledContainerError } from "./unlabelled-container-error";

const run = promisify(execFile);
const PACKAGE_ROOT = join(__dirname, "../..");
const DOCKER_DEADLINE_MS = 30_000;
const READY_WITHIN_MS = 10_000;
const RELOADED_WITHIN_MS = 2_000;
const RELOADED = "Reloaded server configuration";

export type NatsOperation = "publish" | "subscribe";

/** A NATS server in a container of its own, whose `runtime` user loses rights on a configuration reload. Every user's password is its name. */
export class ReloadableNats implements AsyncDisposable {
	static readonly sharedUser = "shared";
	static readonly runtimeUser = "runtime";

	private constructor(
		readonly url: string,
		readonly container: string,
		private readonly directory: string,
		private readonly clock: Clock,
	) {}

	static async start(
		clock: Clock,
		environment: Record<string, string | undefined> = process.env,
	): Promise<ReloadableNats> {
		const label = environment.WORKSPACE_TEST_LABEL;
		if (!label) throw new UnlabelledContainerError();

		const image = await docker("compose", "config", "--images", "nats");
		const directory = await mkdtemp(
			join(environment.TMPDIR ?? tmpdir(), "flume-nats-reloadable-"),
		);
		let container: string | undefined;
		try {
			await configure(directory, { subject: [], operation: "subscribe" });
			container = await docker(
				"run",
				"--detach",
				"--label",
				label,
				"--publish",
				"127.0.0.1::4222",
				"--volume",
				`${directory}:/test-config:ro`,
				image,
				"-c",
				"/test-config/nats.json",
			);
			const server = new ReloadableNats(
				`nats://${await docker("port", container, "4222/tcp")}`,
				container,
				directory,
				clock,
			);
			await pollUntil(
				"the reloadable NATS server accepts a client",
				() => server.accepts(),
				READY_WITHIN_MS,
				clock,
			);

			return server;
		} catch (error) {
			return await undoStart(error, container, directory);
		}
	}

	/** Replaces the runtime user's denied subjects with `subject` and resolves once the server has reloaded. */
	async deny(subject: string, operation: NatsOperation): Promise<void> {
		const before = await this.reloads();

		await configure(this.directory, { subject: [subject], operation });
		await docker("kill", "--signal=HUP", this.container);

		await pollUntil(
			"the NATS server reloads its configuration",
			async () => (await this.reloads()) > before,
			RELOADED_WITHIN_MS,
			this.clock,
		);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await remove(this.container, this.directory);
	}

	private async accepts(): Promise<boolean> {
		try {
			const client = await connect({
				servers: this.url,
				user: ReloadableNats.sharedUser,
				pass: ReloadableNats.sharedUser,
				timeout: 500,
			});
			await client.close();
			return true;
		} catch {
			return false;
		}
	}

	private async reloads(): Promise<number> {
		const { stderr } = await run("docker", ["logs", this.container], {
			timeout: DOCKER_DEADLINE_MS,
		});

		return stderr.split(RELOADED).length - 1;
	}
}

async function docker(...args: string[]): Promise<string> {
	const { stdout } = await run("docker", args, {
		cwd: PACKAGE_ROOT,
		timeout: DOCKER_DEADLINE_MS,
	});

	return stdout.trim();
}

async function remove(container: string, directory: string): Promise<void> {
	await docker("stop", "--timeout", "5", container);
	await docker("rm", container);
	await rm(directory, { recursive: true, force: true });
}

async function undoStart(
	error: unknown,
	container: string | undefined,
	directory: string,
): Promise<never> {
	try {
		if (container === undefined)
			await rm(directory, { recursive: true, force: true });
		else await remove(container, directory);
	} catch (cleanupError) {
		throw new AggregateError(
			[error, cleanupError],
			"the reloadable NATS server failed to start, and its cleanup failed too",
			{ cause: error },
		);
	}
	throw error;
}

async function configure(
	directory: string,
	denied: { subject: string[]; operation: NatsOperation },
): Promise<void> {
	const config = {
		port: 4222,
		jetstream: { store_dir: "/tmp/jetstream" },
		authorization: {
			users: [
				{
					user: ReloadableNats.sharedUser,
					password: ReloadableNats.sharedUser,
				},
				{
					user: ReloadableNats.runtimeUser,
					password: ReloadableNats.runtimeUser,
					permissions: { [denied.operation]: { deny: denied.subject } },
				},
			],
		},
	};

	await writeFile(join(directory, "nats.json"), JSON.stringify(config));
}
