import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { connect } from "@nats-io/transport-node";
import { docker } from "./docker";
import { UnlabelledContainerError } from "./unlabelled-container-error";

const READY_WITHIN_MS = 10_000;
const RELOADED_WITHIN_MS = 2_000;
const RELOADED = "Reloaded server configuration";

export type NatsOperation = "publish" | "subscribe";

interface ServerSettings {
	readonly denied: {
		readonly subject: readonly string[];
		readonly operation: NatsOperation;
	};
	readonly maxPayload: number;
}

const INITIAL_SETTINGS: ServerSettings = {
	denied: { subject: [], operation: "subscribe" },
	maxPayload: 1024 * 1024,
};

/** A NATS server in a container of its own, whose configuration reload takes rights from its `runtime` user or lowers the largest message it accepts. Every user's password is its name. */
export class ReloadableNats implements AsyncDisposable {
	static readonly sharedUser = "shared";
	static readonly runtimeUser = "runtime";

	private settings = INITIAL_SETTINGS;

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

		const { stdout: image } = await docker(
			"compose",
			"config",
			"--images",
			"nats",
		);
		const directory = await mkdtemp(
			join(environment.TMPDIR ?? tmpdir(), "flume-nats-reloadable-"),
		);
		let container: string | undefined;
		try {
			await configure(directory, INITIAL_SETTINGS);
			const started = await docker(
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
			container = started.stdout;
			const { stdout: address } = await docker("port", container, "4222/tcp");
			const server = new ReloadableNats(
				`nats://${address}`,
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
	deny(subject: string, operation: NatsOperation): Promise<void> {
		return this.reload({
			...this.settings,
			denied: { subject: [subject], operation },
		});
	}

	/** Refuses every message whose headers and body together pass `bytes`, and resolves once the server has reloaded. */
	limitPayload(bytes: number): Promise<void> {
		return this.reload({ ...this.settings, maxPayload: bytes });
	}

	private async reload(settings: ServerSettings): Promise<void> {
		const before = await this.reloads();

		this.settings = settings;
		await configure(this.directory, settings);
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
		const { stderr } = await docker("logs", this.container);

		return stderr.split(RELOADED).length - 1;
	}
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
	{ denied, maxPayload }: ServerSettings,
): Promise<void> {
	const config = {
		port: 4222,
		max_payload: maxPayload,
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
