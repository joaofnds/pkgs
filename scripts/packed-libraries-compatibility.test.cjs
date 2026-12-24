const assert = require("node:assert/strict");
const { after, before, describe, test } = require("node:test");
const { PackedService } = require("./test/packed-service.cjs");
const { ReleaseDirectory } = require("./test/release-directory.cjs");
const { versionOf } = require("./test/workspace.cjs");

describe("a service installed from the packed libraries", () => {
	let archives;
	let service;

	before(async () => {
		archives = await ReleaseDirectory.shipped();
		service = await PackedService.installed(archives);
	});

	after(() => {
		service?.remove();
		archives?.remove();
	});

	for (const adapter of ["redis", "nats"]) {
		test(`handles, retries and broadcasts an event on ${adapter} under Node, and exits once stopped`, async () => {
			await assert.doesNotReject(service.runOn(adapter));
		});

		test(`shares its core with flume-${adapter}, which asks for the version packed beside it`, () => {
			const { dependencies, peerDependencies } = service.manifestOf(
				`flume-${adapter}`,
			);

			assert.equal(dependencies, undefined);
			assert.equal(peerDependencies["@joaofnds/flume"], versionOf("flume"));
		});
	}
});
