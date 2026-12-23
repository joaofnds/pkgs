import { PullStatusError } from "../pull-status-error";
import { EndedPull } from "./ended-pull";

export function turnedAwayPull(): EndedPull {
	return new EndedPull(new PullStatusError(409, "Exceeded MaxWaiting"));
}
