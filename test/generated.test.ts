import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { HELPER_FILES } from "../helper.generated.ts";

test("embedded helper is current", () => {
	for (const name of ["helper.mjs", "page-script.js"])
		assert.equal(
			HELPER_FILES[name],
			readFileSync(new URL(`../helper/${name}`, import.meta.url), "utf8"),
			`Rebuild ${name} with npm run helper`,
		);
});
