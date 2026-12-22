import { SystemRandom } from "@joaofnds/flume";
import { createLink, RedisConnection } from "../../src/redis-connection";
import { RedisLink } from "../../src/redis-link";
import { brokerUrl } from "../broker-url";

/** The connections a test opens the way the adapter opens its own, closed together. */
export class OpenedConnections implements AsyncDisposable {
	private readonly random = new SystemRandom();
	private readonly links: RedisLink[] = [];

	async open(name: string, url = brokerUrl()): Promise<RedisConnection> {
		const link = createLink({ url, name, random: this.random });
		this.links.push(link);
		await link.connect();
		return link.connection;
	}

	async close(): Promise<void> {
		await Promise.all(this.links.splice(0).map((link) => link.end()));
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close();
	}
}
