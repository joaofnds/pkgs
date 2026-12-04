export class BrokerAlreadyAttachedError extends Error {
	constructor(readonly instanceId: string) {
		super(`the broker is already attached to instance ${instanceId}`);
		this.name = "BrokerAlreadyAttachedError";
	}
}
