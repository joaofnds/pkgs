import { ComposeServices } from "./compose-services.ts";
import { LabelledLeftovers, Sleep } from "./labelled-leftovers.ts";
import { RunOptions } from "./options.ts";

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

export type Interruption = keyof typeof SIGNAL_EXIT_CODES;

export class ServiceRun {
	private readonly env: NodeJS.ProcessEnv;
	private readonly services: ComposeServices;
	private readonly leftovers: LabelledLeftovers;
	private child?: Bun.Subprocess;
	private interruption?: Interruption;

	constructor(
		private readonly options: RunOptions,
		{ id, sleep }: { readonly id: string; readonly sleep: Sleep },
	) {
		const label = `pkgs.test-run=${id}`;

		this.env = {
			...process.env,
			WORKSPACE_TEST_LABEL: label,
			...(options.isolated && {
				COMPOSE_PROJECT_NAME: `pkgs-test-${options.isolated.service}-${id}`,
			}),
		};
		this.services = new ComposeServices(this.env, options.isolated);
		this.leftovers = new LabelledLeftovers(label, sleep);
	}

	async run(): Promise<number> {
		const codes: number[] = [];

		try {
			codes.push(await this.runCommand());
		} finally {
			codes.push(await this.removeLeftovers());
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

		const brokerUrls = await this.brokerUrls();
		const env = { ...this.env, ...brokerUrls };
		if (this.interruption) return started;

		return this.finished(
			Bun.spawn(Array.from(this.options.command), {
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
		if (!this.options.isolated) return {};

		const listed = await this.services.urls(this.options.isolated);
		const urls = listed.join(" ");

		console.log(`Test fixture ${this.env.COMPOSE_PROJECT_NAME} at ${urls}`);

		return { WORKSPACE_TEST_BROKER_URLS: urls };
	}

	private async removeLeftovers(): Promise<number> {
		try {
			return await this.leftovers.remove();
		} catch (error) {
			console.error(error);

			return 1;
		}
	}
}
