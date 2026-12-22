export class RegistrationClosedError extends Error {
	constructor() {
		super(
			"topics and subscriptions are registered before the first start(), declare(), retire() or stop(); build a new Flume to register more",
		);
		this.name = "RegistrationClosedError";
	}
}
