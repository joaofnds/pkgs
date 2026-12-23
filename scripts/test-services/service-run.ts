import { randomUUID } from "node:crypto";
import { ComposeServices } from "./compose-services.ts";
import { LabelledContainers } from "./labelled-containers.ts";
import { RunOptions } from "./options.ts";

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

export type Interruption = keyof typeof SIGNAL_EXIT_CODES;

/** Runs one command between starting the services it needs and removing them. */
export class ServiceRun {
	private readonly env: NodeJS.ProcessEnv;
	private readonly services: ComposeServices;
	private readonly containers: LabelledContainers;
	private child?: Bun.Subprocess;
	private interruption?: Interruption;

	constructor(private readonly options: RunOptions) {
		const { isolated } = options;
		const label = `pkgs.test-run=${randomUUID()}`;

		this.env = {
			...process.env,
			WORKSPACE_TEST_LABEL: label,
			...(isolated && {
				COMPOSE_PROJECT_NAME: `pkgs-test-${isolated.service}-${randomUUID()}`,
			}),
		};
		this.services = new ComposeServices(this.env, isolated);
		this.containers = new LabelledContainers(label);
	}

	/** Resolves the first exit code that is not zero, or that of the signal that interrupted the run. */
	async run(): Promise<number> {
		const codes: number[] = [];

		try {
			codes.push(await this.runCommand());
		} finally {
			codes.push(await this.removeContainers());
			codes.push(await this.services.down().exited);
		}

		if (this.interruption) return SIGNAL_EXIT_CODES[this.interruption];

		return codes.find((code) => code !== 0) ?? 0;
	}

	interrupt(signal: Interruption): void {
		this.interruption = signal;
		this.child?.kill(signal);
	}

	private async runCommand(): Promise<number> {
		const started = await this.finished(this.services.up());
		if (started !== 0 || this.interruption) return started;

		const env = { ...this.env, ...(await this.brokerUrls()) };
		if (this.interruption) return started;

		return this.finished(
			Bun.spawn([...this.options.command], {
				env,
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
			}),
		);
	}

	private async finished(child: Bun.Subprocess): Promise<number> {
		this.child = child;

		try {
			return await child.exited;
		} finally {
			this.child = undefined;
		}
	}

	private async brokerUrls(): Promise<NodeJS.ProcessEnv> {
		const { isolated } = this.options;
		if (!isolated) return {};

		const urls = (await this.services.urls(isolated)).join(" ");

		console.log(`Test fixture ${this.env.COMPOSE_PROJECT_NAME} at ${urls}`);

		return { WORKSPACE_TEST_BROKER_URLS: urls };
	}

	/** A failure here still lets the services stop. */
	private async removeContainers(): Promise<number> {
		try {
			return await this.containers.remove();
		} catch (error) {
			console.error(error);

			return 1;
		}
	}
}
