import { readFileSync } from "node:fs";
import ts from "typescript";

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

/** Names each function of the file at `path` that spans more than `maxLines`, by its first line. */
export function functionsLongerThan(maxLines: number, path: string): string[] {
	const text = readFileSync(path, "utf8");
	const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node) => {
		if (hasBody(node)) {
			const first = tree.getLineAndCharacterOfPosition(node.getStart(tree));
			const last = tree.getLineAndCharacterOfPosition(node.getEnd());
			const lines = last.line - first.line + 1;

			if (lines > maxLines)
				found.push(`${path}:${first.line + 1} spans ${lines} lines`);
		}
		ts.forEachChild(node, visit);
	};

	visit(tree);
	return found;
}
