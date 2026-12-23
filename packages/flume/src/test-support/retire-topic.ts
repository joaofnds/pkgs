import { topicEntry } from "../application/entry-ref";
import { Topic } from "../index";
import { FakeServer } from "../testing/fake-server";
import { retireEntry } from "./retire-entry";

export function retireTopic(server: FakeServer, topic: string): void {
	retireEntry(server, topicEntry(new Topic(topic)));
}
