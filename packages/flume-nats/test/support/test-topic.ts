import { Topic } from "@joaofnds/flume";

export interface TestTopic {
	readonly topic: Topic;
	readonly token: string;
}
