const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

const { options } = ts.getParsedCommandLineOfConfigFile(
	join(__dirname, "tsconfig.json"),
	{},
	{
		...ts.sys,
		onUnRecoverableConfigFileDiagnostic: ({ messageText }) => {
			throw new Error(ts.flattenDiagnosticMessageText(messageText, "\n"));
		},
	},
);

exports.typeErrorsIn = function typeErrorsIn(readme) {
	const program = join(__dirname, "program.ts");
	const examples = readFileSync(readme, "utf8").matchAll(
		/^```ts\n(.*?)^```$/gms,
	);
	const source = Array.from(examples, ([, example]) => example).join("\n");
	const host = ts.createCompilerHost(options);
	const { readFile, fileExists } = host;

	host.readFile = (file) => (file === program ? source : readFile(file));
	host.fileExists = (file) => file === program || fileExists(file);
	host.getSourceFile = (file, target) =>
		ts.createSourceFile(file, host.readFile(file) ?? "", target);

	return ts
		.getPreEmitDiagnostics(ts.createProgram([program], options, host))
		.map(({ messageText }) =>
			ts.flattenDiagnosticMessageText(messageText, "\n"),
		);
};
