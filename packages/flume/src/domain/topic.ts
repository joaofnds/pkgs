import { validateAddressPart } from "./address-part";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

const RESERVED_TOPIC_SYNTAX = /[*>]|:dead:|(?:^|[.:])redriv(?:e|en)(?:[.:]|$)/;

export class Topic {
	private readonly identity: string;

	constructor(readonly name: string) {
		validateAddressPart(name, "topic");
		this.identity = JSON.stringify(["live", name]);
		Object.freeze(this);
	}

	requirePublishable(field = "topic"): void {
		if (RESERVED_TOPIC_SYNTAX.test(this.name))
			throw new InvalidFlumeConfigurationError(
				field,
				"free of wildcard and reserved routing syntax",
			);
	}

	key(): string {
		return this.identity;
	}

	equals(other: Topic): boolean {
		return this.key() === other.key();
	}
}
