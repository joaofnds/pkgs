import { PullStatusError } from "../pull-status-error";
import { StubEndedPull } from "./stub-ended-pull";

export function turnedAwayPull(): StubEndedPull {
	return new StubEndedPull(new PullStatusError(409, "Exceeded MaxWaiting"));
}
