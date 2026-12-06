import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Flume, Retention, SystemRandom } from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { NatsCluster } from "@joaofnds/flume-test-support";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { TOPOLOGY_STREAM } from "../src/nats-names";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
const HOUR_MS = 60 * 60 * 1000;
const random = new SystemRandom();

interface ApiRequest {
	readonly subject: string;
	readonly body: string;
}

describe("NatsBroker on a three-server cluster", () => {
	let cluster: NatsCluster;
	let urls: string[];
	let flumes: Flume[] = [];

	beforeAll(async () => {
		cluster = await NatsCluster.start(CLUSTER_FILE, random);
		urls = await Promise.all(
			NatsCluster.servers.map((server) => cluster.url(server)),
		);
	}, 120_000);

	afterAll(() => cluster[Symbol.asyncDispose]());

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	function instance(topic: string): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({ servers: urls, replicas: 3 }),
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		flume.on(topic, "charge", new RecordingHandler());
		return flume;
	}

	async function apiRequestsWhile(
		act: () => Promise<void>,
	): Promise<ApiRequest[]> {
		const inspector: NatsConnection = await connect({ servers: urls });
		const requests: ApiRequest[] = [];
		const subscription = inspector.subscribe("$JS.API.>", {
			callback: (_, message) => {
				requests.push({ subject: message.subject, body: message.string() });
			},
		});
		await inspector.flush();
		try {
			await act();
			await inspector.flush();
		} finally {
			subscription.unsubscribe();
			await inspector.close();
		}
		return requests;
	}

	it("reads every topology entry at start with a stream get of the last message on its subject, never a direct get", async () => {
		const topic = `orders.${random.id()}`;
		await instance(topic).declare();

		const requests = await apiRequestsWhile(() => instance(topic).start());

		const reads = requests.filter(
			({ subject }) =>
				subject.startsWith("$JS.API.DIRECT.GET.") ||
				subject.startsWith("$JS.API.STREAM.MSG.GET."),
		);
		expect(reads.length).toBeGreaterThan(0);
		expect(
			reads.map(({ subject, body }) => ({
				subject,
				lastBySubject: "last_by_subj" in JSON.parse(body),
			})),
		).toEqual(
			reads.map(() => ({
				subject: `$JS.API.STREAM.MSG.GET.${TOPOLOGY_STREAM}`,
				lastBySubject: true,
			})),
		);
	}, 60_000);
});
