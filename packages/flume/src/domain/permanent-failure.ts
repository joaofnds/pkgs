export class PermanentFailure extends Error {
	static readonly #instances = new WeakSet<object>();
	override readonly name = "PermanentFailure";

	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		PermanentFailure.#instances.add(this);
	}

	static is(value: unknown): value is PermanentFailure {
		return (
			typeof value === "object" &&
			value !== null &&
			PermanentFailure.#instances.has(value)
		);
	}
}
