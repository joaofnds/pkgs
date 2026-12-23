export class Fault {
	private broken = true;

	get present(): boolean {
		return this.broken;
	}

	repair(): void {
		this.broken = false;
	}
}
