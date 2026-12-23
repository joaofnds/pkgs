import { Topic } from "../index";
import { FakeServer } from "../testing/fake-server";
import { retireEntry } from "./retire-entry";

export function retireTopic(server: FakeServer, topic: string): void {
	retireEntry(server, { kind: "topic", topic: new Topic(topic) });
}
