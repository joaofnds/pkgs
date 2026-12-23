const LIST_TIMEOUT_MS = 5_000;
const REMOVE_TIMEOUT_MS = 30_000;
const LOOKS = 60;
const LOOK_AGAIN_AFTER_MS = 250;

export type Sleep = (ms: number) => Promise<void>;

export class LabelledLeftovers {
	constructor(
		private readonly label: string,
		private readonly sleep: Sleep,
	) {}

	async remove(): Promise<number> {
		await this.waitForContainersToGo();

		const codes = [
			await this.force(await this.containers(), ["rm", "--force", "--volumes"]),
			await this.force(await this.networks(), ["network", "rm"]),
		];

		return codes.find((code) => code !== 0) ?? 0;
	}

	private async waitForContainersToGo(): Promise<void> {
		for (let looks = 1; looks < LOOKS; looks++) {
			if ((await this.containers()).length === 0) return;

			await this.sleep(LOOK_AGAIN_AFTER_MS);
		}
	}

	private async force(
		left: readonly string[],
		removal: readonly string[],
	): Promise<number> {
		if (left.length === 0) return 0;

		console.error(`docker ${removal.join(" ")} what outlived the run: ${left}`);

		return Bun.spawn(["docker", ...removal, ...left], {
			stdout: "ignore",
			stderr: "inherit",
			timeout: REMOVE_TIMEOUT_MS,
			killSignal: "SIGKILL",
		}).exited;
	}

	private containers(): Promise<readonly string[]> {
		return this.labelled("ps", "--all");
	}

	private networks(): Promise<readonly string[]> {
		return this.labelled("network", "ls");
	}

	private async labelled(
		...listing: readonly string[]
	): Promise<readonly string[]> {
		const list = Bun.spawn(
			["docker", ...listing, "--quiet", "--filter", `label=${this.label}`],
			{ stdout: "pipe", stderr: "inherit", timeout: LIST_TIMEOUT_MS },
		);
		const [ids, status] = await Promise.all([
			new Response(list.stdout).text(),
			list.exited,
		]);
		if (status !== 0) throw new Error("Could not list what this run left");

		return ids.split("\n").filter(Boolean);
	}
}
