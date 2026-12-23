import { validateName } from "./name";

export class Topic {
	constructor(readonly name: string) {
		validateName(name, "topic");

		Object.freeze(this);
	}

	equals(other: Topic): boolean {
		return this.name === other.name;
	}
}
