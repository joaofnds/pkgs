export interface RoomLimits {
	readonly count: number;
	readonly bytes: number;
}

export class Room {
	private count = 0;
	private bytes = 0;

	constructor(private readonly limits: RoomLimits) {}

	fits(bytes: number): boolean {
		return (
			this.count < this.limits.count && bytes <= this.limits.bytes - this.bytes
		);
	}

	take(bytes: number): void {
		this.count++;
		this.bytes += bytes;
	}

	free(bytes: number): void {
		this.count--;
		this.bytes -= bytes;
	}
}
