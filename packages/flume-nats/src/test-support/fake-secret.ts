export class FakeSecret {
	private lost = false;

	constructor(private value: string) {}

	read(): string {
		if (this.lost) throw new Error("the secret cannot be read");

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
