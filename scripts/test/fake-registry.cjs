const { once } = require("node:events");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { buffer } = require("node:stream/consumers");
const { checksumOf } = require("./checksum-of.cjs");

class FakeRegistry {
	published = [];
	#versions = new Map();
	#home = mkdtempSync(join(tmpdir(), "flume-release-test-"));
	#server = createServer((request, response) =>
		this.#answer(request, response),
	);

	static async start() {
		const registry = new FakeRegistry();

		registry.#server.listen(0, "127.0.0.1");
		await once(registry.#server, "listening");
		writeFileSync(registry.#settings, settingsFor(registry.url));

		return registry;
	}

	get url() {
		return `http://127.0.0.1:${this.#server.address().port}`;
	}

	/** Hides the settings of whoever runs the tests, which could name another registry. */
	get env() {
		return {
			HOME: this.#home,
			XDG_CONFIG_HOME: this.#home,
			NPM_CONFIG_USERCONFIG: this.#settings,
		};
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
		rmSync(this.#home, { recursive: true, force: true });
	}

	get #settings() {
		return join(this.#home, ".npmrc");
	}

	async #answer(request, response) {
		const name = decodeURIComponent(request.url.slice(1));

		if (request.method === "PUT") {
			this.published.push(await publicationIn(request));
			response.writeHead(201).end("{}");

			return;
		}

		const version = this.#versions.get(name);

		if (version === undefined) {
			response.writeHead(404).end("{}");
		} else {
			response.end(JSON.stringify(metadataOf(name, version)));
		}
	}
}

function settingsFor(url) {
	return [
		`//${new URL(url).host}/:_authToken=\${NODE_AUTH_TOKEN}`,
		`@joaofnds:registry=${url}`,
		"",
	].join("\n");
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
		checksum: checksumOf(Buffer.from(attachment.data, "base64")),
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
