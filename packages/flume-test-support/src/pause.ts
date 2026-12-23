export class Pause {
	private mayHold = false;

	constructor(private readonly resume: () => Promise<void>) {}

	async begin(pause: () => Promise<void>): Promise<void> {
		this.mayHold = true;
		await pause();
	}

	async end(): Promise<void> {
		if (!this.mayHold) return;

		await this.resume();
		this.mayHold = false;
	}
}
