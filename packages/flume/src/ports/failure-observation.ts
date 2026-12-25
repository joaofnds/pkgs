export interface FailureObservation {
	readonly name: string;
	readonly message: string;
	readonly stack?: string;
	readonly cause?: FailureObservation;
}
