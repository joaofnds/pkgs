import { validateName } from "./name";
import { Retention } from "./retention";
import { Topic } from "./topic";

export class TopicDeclaration {
	readonly topic: Topic;
	readonly owner: string;
	readonly retention: Retention;

	constructor(props: { topic: Topic; owner: string; retention: Retention }) {
		validateName(props.owner, "namespace");
		this.topic = props.topic;
		this.owner = props.owner;
		this.retention = props.retention;
		Object.freeze(this);
	}
}
