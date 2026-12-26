export interface InvalidWeight {
	readonly state: string;
	readonly neighbor: string;
	readonly weight: number;
}

export class InvalidWeightError extends Error {
	readonly state: string;
	readonly neighbor: string;
	readonly weight: number;

	constructor(invalid: InvalidWeight) {
		super(
			`the weight from '${invalid.state}' to '${invalid.neighbor}' must be 0 or a finite number above it, got ${invalid.weight}`,
		);
		this.name = "InvalidWeightError";
		this.state = invalid.state;
		this.neighbor = invalid.neighbor;
		this.weight = invalid.weight;
	}
}
