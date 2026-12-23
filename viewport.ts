/** Fixed sizes change Chromium's layout viewport, not its user agent or the person's input device. */
export type Size = { width: number; height: number };
export const presets = {
	phone: { width: 390, height: 844 },
	tablet: { width: 768, height: 1024 },
	desktop: { width: 1440, height: 900 },
};
export type Preset = keyof typeof presets | "fit";
export function viewport(preset: Preset, rotated: boolean): Size | undefined {
	if (preset === "fit") return undefined;
	const { width, height } = presets[preset];
	return rotated ? { width: height, height: width } : { width, height };
}

/** Map a click on the downscaled canvas back to the CSS pixels Chromium reports. */
export function picked(size: Size, box: Size & { left: number; top: number }, clientX: number, clientY: number) {
	const pixel = (offset: number, span: number, length: number) =>
		Math.max(0, Math.min(length - 1, Math.floor((offset * length) / Math.max(span, 1))));
	return { x: pixel(clientX - box.left, box.width, size.width), y: pixel(clientY - box.top, box.height, size.height) };
}

/** Snapshot the exact displayed frame before awaiting DOM inspection. Mark a point, not a possibly stale element box. */
export function markedFrame(source: HTMLCanvasElement, size: Size, x: number, y: number): Promise<Blob> {
	const canvas = document.createElement("canvas");
	const scale = Math.min(1, 1920 / Math.max(source.width, source.height));
	canvas.width = Math.round(source.width * scale);
	canvas.height = Math.round(source.height * scale);
	const ctx = canvas.getContext("2d");
	if (!ctx) return Promise.reject(new Error("Canvas unavailable"));
	ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
	ctx.beginPath();
	ctx.arc((x * canvas.width) / size.width, (y * canvas.height) / size.height, 12, 0, 2 * Math.PI);
	ctx.strokeStyle = "white";
	ctx.lineWidth = 6;
	ctx.stroke();
	ctx.strokeStyle = "#e11d48";
	ctx.lineWidth = 3;
	ctx.stroke();
	return new Promise((resolve, reject) =>
		canvas.toBlob(
			(blob) => (blob ? resolve(blob) : reject(new Error("Could not capture the frame"))),
			"image/jpeg",
			0.9,
		),
	);
}
