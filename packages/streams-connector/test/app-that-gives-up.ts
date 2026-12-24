import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { FakeApp } from "./fake-app";

const [, , url] = process.argv;
const name = randomUUID();
const app = new FakeApp({
	name,
	send: `${name}-sent`,
	receive: name,
	eventEmitter: new EventEmitter2(),
});
app.options.redis.url = url;
app.options.redis.socket = { reconnectStrategy: () => new Error("gave up") };

app.start().then(() => process.send?.("started"));
