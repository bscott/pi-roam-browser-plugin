import assert from "node:assert/strict";
import test from "node:test";
import { picked, presets, viewport } from "../viewport.ts";

test("presets rotate without modifying the original or forcing a viewport in fit mode", () => {
	assert.equal(viewport("fit", true), undefined);
	for (const key of Object.keys(presets) as (keyof typeof presets)[]) {
		const { width, height } = presets[key];
		assert.deepEqual(viewport(key, true), { height: width, width: height });
		assert.deepEqual(viewport(key, false), { width, height });
	}
});
test("picking is relative to the actual scaled picture, bounded in CSS pixels", () => {
	const box = { left: 240, top: 80, width: 195, height: 422 };
	assert.deepEqual(picked(presets.phone, box, 337.5, 291), { x: 195, y: 422 });
	assert.deepEqual(picked(presets.phone, box, 435, 502), { x: 389, y: 843 });
	assert.deepEqual(picked(presets.phone, box, 239, 79), { x: 0, y: 0 });
});
