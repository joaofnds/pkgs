export class ConditionUnmetError extends Error {
	readonly condition: string;
	readonly withinMs: number;

	constructor(props: {
		readonly condition: string;
		readonly withinMs: number;
	}) {
		super(`${props.condition} was not met within ${props.withinMs} ms`);
		this.name = "ConditionUnmetError";
		this.condition = props.condition;
		this.withinMs = props.withinMs;
	}
}
