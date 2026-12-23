export class FakeSecret {
	readonly failure = new Error("the secret cannot be read");
	private lost = false;

	constructor(private value: string) {}

	read(): string {
		if (this.lost) throw this.failure;

		return this.value;
	}

	lose(): void {
		this.lost = true;
	}

	rotate(value: string): void {
		this.lost = false;
		this.value = value;
	}
}
