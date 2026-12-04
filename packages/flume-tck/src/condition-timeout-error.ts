export class ConditionTimeoutError extends Error {
	constructor(
		readonly condition: string,
		readonly withinMs: number,
	) {
		super(`${condition} did not happen within ${withinMs} ms`);
		this.name = "ConditionTimeoutError";
	}
}
