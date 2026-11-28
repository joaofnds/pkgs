import { FailureObservation } from "@joaofnds/flume";
export interface ConsumerStop<Failure = FailureObservation> {
	readonly stream: string;
	readonly group: string;
	readonly error: Failure;
}
