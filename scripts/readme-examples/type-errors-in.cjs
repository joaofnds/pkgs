const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

const { options, errors } = ts.getParsedCommandLineOfConfigFile(
	join(__dirname, "tsconfig.json"),
	{},
	{
		...ts.sys,
		onUnRecoverableConfigFileDiagnostic: ({ messageText }) => {
			throw new Error(ts.flattenDiagnosticMessageText(messageText, "\n"));
		},
	},
);

exports.typeErrorsIn = function typeErrorsIn(guides) {
	const program = join(__dirname, "program.ts");
	const source = guides.flatMap(examplesIn).join("\n");
	const host = ts.createCompilerHost(options);
	const { readFile, fileExists } = host;

	host.readFile = (file) => (file === program ? source : readFile(file));
	host.fileExists = (file) => file === program || fileExists(file);
	host.getSourceFile = (file, target) =>
		ts.createSourceFile(file, host.readFile(file) ?? "", target);

	const compiled = ts.createProgram([program], options, host);
	const examples = compiled.getSourceFile(program);

	return [...errors, ...ts.getPreEmitDiagnostics(compiled, examples)].map(
		({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n"),
	);
};

function examplesIn(guide) {
	const examples = readFileSync(guide, "utf8").matchAll(
		/^```ts\n(.*?)^```$/gms,
	);
	return Array.from(examples, ([, example]) => example);
}
