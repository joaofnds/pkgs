const { readFileSync } = require("node:fs");

exports.examplesIn = function examplesIn(guide) {
	const examples = readFileSync(guide, "utf8").matchAll(
		/^```ts\n(.*?)^```$/gms,
	);
	return Array.from(examples, ([, example]) => example);
};
