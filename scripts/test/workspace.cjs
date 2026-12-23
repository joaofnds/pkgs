const { join } = require("node:path");

const root = join(__dirname, "../..");
const libraries = ["flume", "flume-redis", "flume-nats"];

function scoped(library) {
	return `@joaofnds/${library}`;
}

function folderOf(library) {
	return join(root, "packages", library);
}

function versionOf(library) {
	return require(join(folderOf(library), "package.json")).version;
}

module.exports = { root, libraries, scoped, folderOf, versionOf };
