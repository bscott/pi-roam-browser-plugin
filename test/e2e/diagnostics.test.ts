import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Command, CommandAnswer } from "../../contract.ts";

type Entry = { method: string; url: string; status: number | null; error?: string };
type Logs = { console: unknown[]; failed: unknown[]; next: number };
type ElementInfo = { selector: string; text: string; rect: { width: number }; styles: Record<string, string> };

test(
	"isolated inspection, bounded network history and clearing diagnostics on resume",
	{
		skip: process.env.PI_ROAM_BROWSER_TESTS !== "1",
	},
	async (t) => {
		const folder = mkdtempSync(join(tmpdir(), "browser-diagnostics-"));
		const late = Promise.withResolvers<ServerResponse>();
		const site = createServer((req, res) => {
			switch (req.url) {
				case "/redirect":
					return res.writeHead(302, { location: "/good" }).end();
				case "/late":
					return late.resolve(res);
				case "/abort":
					return req.socket.destroy();
				case "/missing":
					return res.writeHead(404, { "X-Private": "private-header" }).end("private-response");
				case "/":
					return res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>body{margin:0}div{width:300px;height:100px;color:red}input{display:block;height:50px}</style>
    <div id="foo:bar">Hello <strong>there</strong><textarea hidden>private-field</textarea><span contenteditable>private-field</span></div>
    <input type=password value=private-field>
    <script>
     document.elementFromPoint=()=>null;
     console.log('hello');
     window.ready=Promise.all([fetch('/redirect'),fetch('/missing',{method:'POST',body:'private-body'}),fetch('/abort').catch(()=>{})]);
    </script>`);
				default:
					return res.writeHead(200).end();
			}
		});
		t.after(() => {
			site.close();
			site.closeAllConnections();
			rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const address = site.address();
		assert(address && typeof address !== "string");
		const url = `http://127.0.0.1:${address.port}/`;
		const file = fileURLToPath(new URL("../../helper/helper.mjs", import.meta.url));
		execFileSync(process.execPath, [file, "ensure", folder], {
			env: { ...process.env, BSCOTT_BROWSER_SLICE: "bscottinspecttest", BSCOTT_BROWSER_IDLE_MS: "60000" },
		});
		const { port, token } = JSON.parse(readFileSync(join(folder, "run.json"), "utf8"));
		const post = async (path: string, body?: Command) => {
			const response = await fetch(`http://127.0.0.1:${port}${path}`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
			});
			assert(response.ok);
			return (await response.json()) as CommandAnswer;
		};
		try {
			const command = async <T>(body: Command) => {
				const answer = await post("/browsers/test/command", body);
				assert(answer.ok, JSON.stringify(answer));
				return answer.value as T;
			};
			const evaluate = async (code: string) => {
				const answer = await command<{ ok: boolean }>({ name: "evaluate", code });
				assert(answer.ok, JSON.stringify(answer));
			};
			const network = () => command<Entry[]>({ name: "network" });
			const logs = () => command<Logs>({ name: "console" });
			const empty = async () => {
				assert.deepEqual(await network(), []);
				const entries = await logs();
				assert.deepEqual(entries.console, []);
				assert.deepEqual(entries.failed, []);
			};
			await command({ name: "clear-diagnostics" });
			assert.equal((await command<{ status: string }>({ name: "state" })).status, "stopped");
			const { tab } = await command<{ tab: number }>({ name: "goto", url });
			await evaluate("await window.ready");
			const requests = await network();
			assert(requests.some((r) => r.status === 302));
			assert(requests.some((r) => r.status === 404 && r.method === "POST"));
			assert(requests.some((r) => r.status === null && r.error));
			assert.doesNotMatch(JSON.stringify(requests), /private-/);
			const inspect = (y: number) => command<ElementInfo>({ name: "inspect", tab, x: 5, y });
			const element = await inspect(40);
			assert.equal(element.selector, "div#foo\\:bar");
			assert.equal(element.text, "Hello there");
			assert.equal(element.rect.width, 300);
			assert.equal(element.styles.color, "rgb(255, 0, 0)");
			assert.doesNotMatch(JSON.stringify(await inspect(115)), /private-field/);
			await evaluate(
				`const host=document.createElement('aside');document.body.prepend(host);host.attachShadow({mode:'open'}).innerHTML='<button id="inside">Pick</button>'`,
			);
			assert.equal((await inspect(5)).selector, "button#inside");
			const before = await logs();
			assert(before.failed.length && before.console.length);
			await command({ name: "tab-open", url });
			await assert.rejects(inspect(40), /"code":"tab"/);
			await evaluate("await window.ready;window.pending=fetch('/late')");
			const response = await late.promise;
			assert((await logs()).console.length);
			await command({ name: "clear-diagnostics" });
			response.writeHead(404).end();
			await evaluate("await window.pending");
			await empty();
			await command({ name: "tab-select", tab });
			await empty();
			await evaluate("console.log('new')");
			assert((await logs()).next > before.next);
			await evaluate(`await Promise.all(Array.from({length:302},(_,i)=>fetch('/good?'+i+'-'+'x'.repeat(800))))`);
			const recent = await network();
			assert.equal(recent.length, 300);
			assert(recent.every((entry) => entry.url.length === 500));
		} finally {
			try {
				await post("/browsers/test/remove");
			} finally {
				await post("/quit");
			}
		}
	},
);
