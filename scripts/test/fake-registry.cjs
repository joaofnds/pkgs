const { once } = require("node:events");
const { createServer } = require("node:http");
const { buffer } = require("node:stream/consumers");

class FakeRegistry {
	published = [];
	#versions = new Map();
	#server = createServer((request, response) =>
		this.#answer(request, response),
	);

	static async start() {
		const registry = new FakeRegistry();

		registry.#server.listen(0, "127.0.0.1");
		await once(registry.#server, "listening");

		return registry;
	}

	get url() {
		return `http://127.0.0.1:${this.#server.address().port}`;
	}

	holds(name, version) {
		this.#versions.set(name, version);
	}

	reset() {
		this.published = [];
		this.#versions.clear();
	}

	async stop() {
		this.#server.close();
		await once(this.#server, "close");
	}

	async #answer(request, response) {
		const name = decodeURIComponent(request.url.slice(1));

		if (request.method === "PUT") {
			this.published.push(await publicationIn(request));
			response.writeHead(201).end("{}");
			return;
		}

		const version = this.#versions.get(name);

		if (version === undefined) response.writeHead(404).end("{}");
		else response.end(JSON.stringify(metadataOf(name, version)));
	}
}

async function publicationIn(request) {
	const {
		name,
		versions,
		"dist-tags": tags,
		_attachments,
	} = JSON.parse(await buffer(request));
	const [attachment] = Object.values(_attachments);

	return {
		name,
		versions: Object.keys(versions),
		tags,
		archive: Buffer.from(attachment.data, "base64"),
		authorization: request.headers.authorization,
	};
}

function metadataOf(name, version) {
	return {
		name,
		"dist-tags": { latest: version },
		versions: { [version]: { name, version } },
	};
}

module.exports = { FakeRegistry };
