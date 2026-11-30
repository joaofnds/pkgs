import { dirname, join } from "node:path";
import ts from "typescript";

interface SourceLine {
	readonly text: string;
	readonly readmeLine: number;
}

interface Directive {
	readonly line: number;
	readonly module: string | undefined;
	readonly context: readonly SourceLine[];
}

interface Snippet {
	readonly fileName: string;
	readonly lines: readonly SourceLine[];
}

const fenceOpen = /^```(ts|typescript|js|javascript)\s*$/;
const fenceClose = /^```\s*$/;
const directiveOpen = /^<!-- snippet(?: module ([\w-]+))?\s*(-->)?$/;
const directiveClose = /^-->$/;
const slot = "{{snippet}}";

const typescript: ts.CompilerOptions = {
	strict: true,
	noEmit: true,
	allowJs: true,
	checkJs: true,
	skipLibCheck: true,
	target: ts.ScriptTarget.ESNext,
	lib: ["lib.esnext.d.ts"],
	module: ts.ModuleKind.Preserve,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	moduleDetection: ts.ModuleDetectionKind.Force,
	types: ["node"],
};

const javascript: ts.CompilerOptions = { ...typescript, noImplicitAny: false };

export function compileReadmeSnippets(
	readmePath: string,
	markdown: string,
): string[] {
	const root = join(__dirname, ".readme", readmePath.replace(/\W+/g, "-"));
	const snippets = new Map(
		extractSnippets(readmePath, markdown).map((snippet) => [
			join(root, snippet.fileName),
			snippet,
		]),
	);
	const host = virtualHost(root, snippets);
	const files = [...snippets.keys()];
	const diagnostics = [
		...diagnose(
			files.filter((file) => file.endsWith(".ts")),
			typescript,
			host,
		),
		...diagnose(
			files.filter((file) => file.endsWith(".js")),
			javascript,
			host,
		),
	];

	return diagnostics.map((diagnostic) =>
		locate(readmePath, snippets, diagnostic),
	);
}

function diagnose(
	files: readonly string[],
	options: ts.CompilerOptions,
	host: ts.CompilerHost,
): readonly ts.Diagnostic[] {
	return ts.getPreEmitDiagnostics(ts.createProgram(files, options, host));
}

function extractSnippets(readmePath: string, markdown: string): Snippet[] {
	const lines = markdown.split("\n");
	const snippets: Snippet[] = [];
	const modules = new Set<string>();
	let directive: Directive | undefined;
	let index = 0;
	while (index < lines.length) {
		const header = directiveOpen.exec(lines[index]);
		const fence = fenceOpen.exec(lines[index]);
		if (header) {
			const inline = header[2] !== undefined;
			const context = inline
				? []
				: linesUntil(lines, index + 1, directiveClose);
			directive = { line: index + 1, module: header[1], context };
			index += inline ? 1 : context.length + 2;
			if (index > lines.length)
				throw new Error(
					`${readmePath}:${directive.line}: unclosed snippet directive`,
				);
			if (!fenceOpen.test(lines[index] ?? ""))
				throw new Error(
					`${readmePath}:${directive.line}: a snippet directive must sit directly above a code fence`,
				);
		} else if (fence) {
			const body = linesUntil(lines, index + 1, fenceClose);
			const name = directive?.module;
			if (name !== undefined && modules.has(name))
				throw new Error(
					`${readmePath}:${index + 1}: snippet module ${name} is already defined`,
				);
			if (name !== undefined) modules.add(name);
			snippets.push(snippet(fence[1], index, body, directive));
			directive = undefined;
			index += body.length + 2;
		} else {
			index++;
		}
	}

	return snippets;
}

function linesUntil(
	lines: readonly string[],
	start: number,
	close: RegExp,
): SourceLine[] {
	const end = lines.findIndex(
		(text, index) => index >= start && close.test(text),
	);

	return lines
		.slice(start, end === -1 ? lines.length : end)
		.map((text, offset) => ({ text, readmeLine: start + offset + 1 }));
}

function snippet(
	language: string,
	fenceIndex: number,
	body: readonly SourceLine[],
	directive: Directive | undefined,
): Snippet {
	const extension = language.startsWith("j") ? "js" : "ts";
	const name = directive?.module ?? `snippet-${fenceIndex + 1}`;

	return {
		fileName: `${name}.${extension}`,
		lines: place(body, directive?.context ?? []),
	};
}

function place(
	body: readonly SourceLine[],
	context: readonly SourceLine[],
): SourceLine[] {
	const at = context.findIndex((line) => line.text.trim() === slot);
	if (at === -1) return [...context, ...body];

	return [...context.slice(0, at), ...body, ...context.slice(at + 1)];
}

function virtualHost(
	root: string,
	snippets: ReadonlyMap<string, Snippet>,
): ts.CompilerHost {
	const host = ts.createCompilerHost(typescript, true);
	const text = (fileName: string) =>
		snippets
			.get(fileName)
			?.lines.map((line) => line.text)
			.join("\n");
	const { fileExists, readFile, getSourceFile } = host;

	return {
		...host,
		getCurrentDirectory: () => dirname(__dirname),
		directoryExists: (directoryName) =>
			directoryName === root || ts.sys.directoryExists(directoryName),
		fileExists: (fileName) =>
			snippets.has(fileName) || fileExists.call(host, fileName),
		readFile: (fileName) => text(fileName) ?? readFile.call(host, fileName),
		getSourceFile: (fileName, language, ...rest) => {
			const source = text(fileName);
			if (source === undefined)
				return getSourceFile.call(host, fileName, language, ...rest);

			return ts.createSourceFile(fileName, source, language);
		},
	};
}

function locate(
	readmePath: string,
	snippets: ReadonlyMap<string, Snippet>,
	diagnostic: ts.Diagnostic,
): string {
	const message = `TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
	if (!diagnostic.file || diagnostic.start === undefined) return message;

	const { line } = diagnostic.file.getLineAndCharacterOfPosition(
		diagnostic.start,
	);
	const block = snippets.get(diagnostic.file.fileName);
	if (!block) return `${diagnostic.file.fileName}:${line + 1}: ${message}`;

	return `${readmePath}:${block.lines[line].readmeLine}: ${message}`;
}
