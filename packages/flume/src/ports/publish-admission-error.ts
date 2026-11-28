import { PublishOutcomeError } from "./publish-outcome-error";

export class PublishAdmissionError extends PublishOutcomeError {
	constructor(
		readonly reason: "capacity" | "deadline" | "reservation" = "capacity",
	) {
		super("refused", reason);
		this.name = "PublishAdmissionError";
	}
}
