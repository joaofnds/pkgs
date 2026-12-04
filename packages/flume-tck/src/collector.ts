import { ConditionWait } from "./wait";

export class Collector<T> {
	private readonly collected: T[] = [];

	constructor(private readonly wait: ConditionWait) {}

	get items(): readonly T[] {
		return this.collected;
	}

	add(item: T): void {
		this.collected.push(item);
		this.wait.changed();
	}
}
