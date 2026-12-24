import { validateName } from "./name";

export class Topic {
	constructor(readonly name: string) {
		validateName(name, "topic");
	}

	equals(other: Topic): boolean {
		return this.name === other.name;
	}
}
