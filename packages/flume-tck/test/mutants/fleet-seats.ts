export class FleetSeats {
	private taken = 0;
	private readonly waiting: (() => void)[] = [];

	constructor(private readonly seats: number) {}

	async take(): Promise<void> {
		if (this.taken < this.seats) {
			this.taken += 1;
			return;
		}

		const seated = Promise.withResolvers<void>();

		this.waiting.push(seated.resolve);
		await seated.promise;
	}

	free(): void {
		const next = this.waiting.shift();
		if (next) {
			next();
		} else {
			this.taken -= 1;
		}
	}
}
