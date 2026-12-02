import { BrokerError } from "./broker-error";

export class ReadyDeadlineError extends BrokerError {
	constructor(deadline: number) {
		super(`redis connection was not ready within its ${deadline}ms deadline`);
		this.name = "ReadyDeadlineError";
	}
}
