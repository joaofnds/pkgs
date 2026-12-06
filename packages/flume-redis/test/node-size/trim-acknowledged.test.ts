import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemRandom } from "@joaofnds/flume";
import { createConnection, RedisConnection } from "../../src/redis-connection";
import { trimAcknowledged } from "../../src/trim-acknowledged";
import { brokerUrl } from "../broker-url";

const random = new SystemRandom();

/** Both settings at 0 let one node hold every entry of a stream. */
const ONE_NODE = {
	"stream-node-max-entries": "0",
	"stream-node-max-bytes": "0",
};

describe(trimAcknowledged, () => {
	let control: RedisConnection;

	beforeAll(async () => {
		control = createConnection({
			url: brokerUrl(),
			name: "node-size-trim-test",
			random,
		});
		await control.connect();
	});

	afterAll(() => control.destroy());

	/** Stores entries at the milliseconds 1 to `count` of a new stream in one node. */
	async function oneNodeOf(count: number): Promise<string> {
		const stream = `flume-node-size-trim:${random.id()}`;
		const previous = await control.configGet(Object.keys(ONE_NODE));
		await control.configSet(ONE_NODE);
		try {
			const adds = control.multi();
			for (let ms = 1; ms <= count; ms += 1)
				adds.xAdd(stream, `${ms}-0`, { envelope: `${ms}` });
			await adds.exec();
		} finally {
			await control.configSet(previous);
		}
		return stream;
	}

	it("removes what every group acknowledged when one node holds the stream", async () => {
		const stream = await oneNodeOf(10_100);
		await control.xGroupCreate(stream, "billing:charge", "10050-0");

		await trimAcknowledged(control, stream, "nothing");

		const first = await control.xRange(stream, "-", "+", { COUNT: 1 });
		expect(first?.map((entry) => entry?.id)).toEqual(["10051-0"]);
	});
});
