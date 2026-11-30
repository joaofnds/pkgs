import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { compileReadmeSnippets } from "./readme-snippets";

const readme = (...lines: string[]) => lines.join("\n");

describe("compileReadmeSnippets", () => {
	it("reports a block that imports a missing export at its README line", () => {
		const markdown = readme(
			"# Example",
			"",
			"```ts",
			'import { MissingThing } from "@joaofnds/flume";',
			"```",
		);

		const diagnostics = compileReadmeSnippets("README.md", markdown);

		assert.equal(diagnostics.length, 1);
		assert.match(diagnostics[0], /^README\.md:4: TS2305 /);
	});

	it("compiles a block against the declarations its directive gives it", () => {
		const markdown = readme(
			"<!-- snippet",
			"declare const order: { readonly id: string };",
			"-->",
			"```ts",
			"const id: string = order.id;",
			"```",
		);

		assert.deepEqual(compileReadmeSnippets("README.md", markdown), []);
	});

	it("reports an error inside a wrapped block at its README line", () => {
		const markdown = readme(
			"<!-- snippet",
			"const settings: { retries: number; timeoutMs: number } = {",
			"{{snippet}}",
			"};",
			"-->",
			"```ts",
			"retries: 3,",
			'timeoutMs: "slow",',
			"```",
		);

		const diagnostics = compileReadmeSnippets("README.md", markdown);

		assert.equal(diagnostics.length, 1);
		assert.match(diagnostics[0], /^README\.md:8: TS2322 /);
	});

	it("lets a block import what a named block exports", () => {
		const markdown = readme(
			"<!-- snippet module billing -->",
			"```ts",
			'export const topic = "billing";',
			"```",
			"",
			"```ts",
			'import { topic } from "./billing";',
			"const name: string = topic;",
			"```",
		);

		assert.deepEqual(compileReadmeSnippets("README.md", markdown), []);
	});

	it("checks a javascript block as javascript", () => {
		const markdown = readme(
			"```js",
			"/** @type {number} */",
			'const retries = "three";',
			"```",
		);

		const diagnostics = compileReadmeSnippets("README.md", markdown);

		assert.equal(diagnostics.length, 1);
		assert.match(diagnostics[0], /^README\.md:3: TS2322 /);
	});

	it("accepts an unannotated javascript parameter", () => {
		const markdown = readme(
			"```js",
			"function greet(name) {",
			"  return name.toUpperCase();",
			"}",
			"```",
		);

		assert.deepEqual(compileReadmeSnippets("README.md", markdown), []);
	});

	it("checks a javascript module a typescript block imports as javascript", () => {
		const markdown = readme(
			"<!-- snippet module greet -->",
			"```js",
			"export function greet(name) {",
			"  return name.toUpperCase();",
			"}",
			"```",
			"",
			"```ts",
			'import { greet } from "./greet";',
			'const greeting: string = greet("ada");',
			"```",
		);

		assert.deepEqual(compileReadmeSnippets("README.md", markdown), []);
	});

	describe("when a directive is malformed", () => {
		it("rejects a directive that never closes", () => {
			const markdown = readme("<!-- snippet", "declare const order: string;");

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message: "README.md:1: unclosed snippet directive",
			});
		});

		it("rejects a directive that does not sit directly above a code fence", () => {
			const markdown = readme(
				"<!-- snippet module billing -->",
				"",
				"```ts",
				'export const topic = "billing";',
				"```",
			);

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message:
					"README.md:1: a snippet directive must sit directly above a code fence",
			});
		});

		it("rejects a module name that an earlier block already took", () => {
			const markdown = readme(
				"<!-- snippet module billing -->",
				"```ts",
				'export const topic = "billing";',
				"```",
				"<!-- snippet module billing -->",
				"```ts",
				'export const topic = "shipping";',
				"```",
			);

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message: "README.md:6: snippet module billing is already defined",
			});
		});

		it("rejects a module name that an unnamed block already took", () => {
			const markdown = readme(
				"```ts",
				'export const topic = "billing";',
				"```",
				"<!-- snippet module snippet-1 -->",
				"```ts",
				'export const topic = "shipping";',
				"```",
			);

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message: "README.md:5: snippet module snippet-1 is already defined",
			});
		});
	});

	describe("when a code fence cannot be compiled", () => {
		it("rejects a fence that never closes", () => {
			const markdown = readme("```ts", 'const topic = "billing";');

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message: "README.md:1: unclosed code fence",
			});
		});

		it("rejects a fence tagged with a language it does not compile", () => {
			const markdown = readme("```tsx", "const view = <p />;", "```");

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message:
					"README.md:1: tag a code fence ts, typescript, js or javascript, or sh or nothing for one that is not compiled",
			});
		});

		it("rejects an indented fence", () => {
			const markdown = readme("1. Run it:", "   ```ts", "   run();", "   ```");

			assert.throws(() => compileReadmeSnippets("README.md", markdown), {
				message: "README.md:2: an indented code fence is not compiled",
			});
		});
	});

	it("skips the body of a fence that is not compiled", () => {
		const markdown = readme("```", "<!-- snippet", "```ts", "```");

		assert.deepEqual(compileReadmeSnippets("README.md", markdown), []);
	});
});

describe("published READMEs", () => {
	for (const name of ["flume", "flume-redis", "flume-nats", "throughput"]) {
		it(`compiles every code block in ${name}`, async () => {
			const markdown = await readFile(
				join(__dirname, "../..", name, "README.md"),
				"utf8",
			);

			assert.deepEqual(
				compileReadmeSnippets(`packages/${name}/README.md`, markdown),
				[],
			);
		});
	}
});
