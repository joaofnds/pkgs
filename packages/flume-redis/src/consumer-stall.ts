import { FailureObservation } from "@joaofnds/flume";
export interface ConsumerStall<Failure = FailureObservation> {
	readonly stream: string;
	readonly group: string;
	readonly consecutive: number;
	readonly error: Failure;
}
