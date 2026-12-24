import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { FakeApp } from "./fake-app";

const [, , url, attempts] = process.argv;
const name = randomUUID();
const app = new FakeApp({
	name,
	send: `${name}-sent`,
	receive: name,
	eventEmitter: new EventEmitter2(),
});
app.options.redis.url = url;
app.options.redis.socket = {
	reconnectStrategy: (retries) =>
		retries < Number(attempts) ? 10 : new Error("gave up"),
};
app.options.receiveEvents = [];

app.start().then(() => process.send?.("started"));
