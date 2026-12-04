import { validateName } from "./name";

export class Topic {
	private readonly identity: string;

	constructor(readonly name: string) {
		validateName(name, "topic");
		this.identity = JSON.stringify(["live", name]);
		Object.freeze(this);
	}

	key(): string {
		return this.identity;
	}

	equals(other: Topic): boolean {
		return this.key() === other.key();
	}
}
