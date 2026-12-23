export function failuresIn(failure: unknown): readonly unknown[] {
	return failure instanceof AggregateError
		? failure.errors.flatMap(failuresIn)
		: [failure];
}
