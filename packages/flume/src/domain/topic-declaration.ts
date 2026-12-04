import { InvalidDeclarationError } from "./invalid-declaration-error";
import { validateName } from "./name";
import { Retention } from "./retention";
import { Topic } from "./topic";

export class TopicDeclaration {
	readonly topic: Topic;
	readonly owner: string;
	readonly retention: Retention;

	constructor(props: { topic: Topic; owner: string; retention: Retention }) {
		validateName(props.owner, "namespace");
		if (!(props.retention instanceof Retention))
			throw new InvalidDeclarationError({
				field: "retention",
				requirement: "a Retention built by Retention.untilAcknowledged",
			});

		this.topic = props.topic;
		this.owner = props.owner;
		this.retention = props.retention;
		Object.freeze(this);
	}
}
