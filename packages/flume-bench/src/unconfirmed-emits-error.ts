export class UnconfirmedEmitsError extends Error {
	override readonly name = "UnconfirmedEmitsError";

	constructor([first, ...rest]: readonly unknown[]) {
		super(`${1 + rest.length} emits ended without a confirmation`, {
			cause: first,
		});
	}
}
