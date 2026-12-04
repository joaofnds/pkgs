export class DuplicateSubscriptionError extends Error {
	override readonly name = "DuplicateSubscriptionError";

	constructor(
		readonly topic: string,
		readonly namespace: string | undefined,
		readonly subscription: string,
	) {
		super(
			`subscription "${subscription}" of namespace "${namespace}" on topic "${topic}" is already registered`,
		);
	}
}
