import { Topic } from "./topic";

export class Event<T = unknown> {
	readonly topic: Topic;
	readonly payload: T;
	readonly id: string;
	readonly producer: string;
	readonly deliveryCount: number;
	readonly dispatchedAt: Date;

	constructor(props: {
		topic: Topic;
		payload: T;
		id: string;
		producer: string;
		deliveryCount: number;
		dispatchedAt: Date;
	}) {
		this.topic = props.topic;
		this.payload = props.payload;
		this.id = props.id;
		this.producer = props.producer;
		this.deliveryCount = props.deliveryCount;
		this.dispatchedAt = props.dispatchedAt;
	}
}
