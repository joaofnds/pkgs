import { FakeApp } from "./fake-app";

const [, , url, attempts] = process.argv;
const app = FakeApp.withOwnStreams();
app.options.redis.url = url;
app.options.redis.socket = {
	reconnectStrategy: (retries) =>
		retries < Number(attempts) ? 10 : new Error("gave up"),
};
app.options.receiveEvents = [];

app.start().then(() => process.send?.("started"));
