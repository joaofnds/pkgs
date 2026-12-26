const { createHash } = require("node:crypto");

exports.checksumOf = function checksumOf(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
};
