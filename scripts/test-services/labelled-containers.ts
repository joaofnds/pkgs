const LIST_TIMEOUT_MS = 5_000;
const REMOVE_TIMEOUT_MS = 30_000;
const LOOKS = 60;
const LOOK_AGAIN_AFTER_MS = 250;

/** The containers a run's tests started, which carry its label. */
export class LabelledContainers {
	constructor(private readonly label: string) {}

	/**
	 * A test stops its own containers with TERM and --rm removes them once they
	 * exit, so this waits for that and removes by force only what outlives the
	 * wait. Resolves the exit code of the removal.
	 */
	async remove(): Promise<number> {
		const left = await this.afterStopping();
		if (left.length === 0) return 0;

		console.error(`Removing test containers that outlived the run: ${left}`);

		return Bun.spawn(["docker", "rm", "--force", "--volumes", ...left], {
			stdout: "ignore",
			stderr: "inherit",
			timeout: REMOVE_TIMEOUT_MS,
			killSignal: "SIGKILL",
		}).exited;
	}

	private async afterStopping(): Promise<readonly string[]> {
		let left = await this.ids();

		for (let looks = 1; left.length > 0 && looks < LOOKS; looks++) {
			await Bun.sleep(LOOK_AGAIN_AFTER_MS);
			left = await this.ids();
		}

		return left;
	}

	private async ids(): Promise<readonly string[]> {
		const list = Bun.spawn(
			["docker", "ps", "--all", "--quiet", "--filter", `label=${this.label}`],
			{ stdout: "pipe", stderr: "inherit", timeout: LIST_TIMEOUT_MS },
		);
		const [ids, status] = await Promise.all([
			new Response(list.stdout).text(),
			list.exited,
		]);
		if (status !== 0)
			throw new Error("Could not list this run's test containers");

		return ids.split("\n").filter(Boolean);
	}
}
