import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const MAX_LINES = 70;
const source = join(__dirname, "../src");

function hasBody(node: ts.Node): boolean {
	return (
		(ts.isFunctionDeclaration(node) ||
			ts.isFunctionExpression(node) ||
			ts.isArrowFunction(node) ||
			ts.isMethodDeclaration(node) ||
			ts.isConstructorDeclaration(node) ||
			ts.isGetAccessorDeclaration(node) ||
			ts.isSetAccessorDeclaration(node)) &&
		node.body !== undefined
	);
}

function longFunctions(file: string): string[] {
	const text = readFileSync(join(source, file), "utf8");
	const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node) => {
		if (hasBody(node)) {
			const first = tree.getLineAndCharacterOfPosition(node.getStart(tree));
			const last = tree.getLineAndCharacterOfPosition(node.getEnd());
			const lines = last.line - first.line + 1;

			if (lines > MAX_LINES)
				found.push(`${file}:${first.line + 1} spans ${lines} lines`);
		}
		ts.forEachChild(node, visit);
	};

	visit(tree);
	return found;
}

describe("contract kit source", () => {
	it(`keeps every function within ${MAX_LINES} lines`, () => {
		const files = [...new Bun.Glob("**/*.ts").scanSync({ cwd: source })];

		expect(files.sort().flatMap(longFunctions)).toEqual([]);
	});
});
