// Runs the plugin against a fake GoXLR Utility and a stand-in for SignalRGB's runtime.
// Set DUMP_REQUESTS=<file> to save every request the plugin made, one JSON per line.
import {test, beforeEach, after} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import * as plugin from "../GoXLR.js";

const API = "http://127.0.0.1:14564/api/command";
let latency = 0, queue = Promise.resolve(), requests, mixers, failWith, pixel, controllers, logs, layout;

const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", d => { body += d; });
	req.on("end", async () => {
		// Like the real daemon, run commands strictly one at a time.
		await (queue = queue.then(() => (latency ? sleep(latency) : undefined)));
		assert.equal(req.url, "/api/command");
		assert.equal(req.headers["content-type"], "application/json");
		requests.push(JSON.parse(body));
		if (process.env.DUMP_REQUESTS) { fs.appendFileSync(process.env.DUMP_REQUESTS, `${body}\n`); }
		res.end(JSON.stringify(failWith ? {Error: failWith} : body === '"GetStatus"' ? {Status: {mixers}} : "Ok"));
	});
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => { server.close(); server.closeAllConnections(); });

// Just enough XMLHttpRequest, redirected to the fake daemon's port.
globalThis.XMLHttpRequest = class {
	open(method, url) { assert.equal(url, API); this.method = method; this.headers = {}; }
	setRequestHeader(k, v) { this.headers[k] = v; }
	async send(body) {
		try {
			const r = await fetch(`http://127.0.0.1:${server.address().port}/api/command`, {method: this.method, headers: this.headers, body});
			this.responseText = await r.text();
			this.status = r.status;
		} catch { this.status = 0; }
		this.readyState = 4;
		this.onreadystatechange();
	}
};

function status(type, animation = "None") {
	const colours = {colour_one: "111111", colour_two: "222222", colour_three: "333333"};
	const sampler = type === "Mini" ? {} : Object.fromEntries(["A", "B", "C"].map(b => [`SamplerSelect${b}`, {off_style: "Dimmed", colours}]));

	return {hardware: {device_type: type}, profile_name: "Stream", lighting: {sampler, animation: {supported: true, mode: animation}}};
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function render(ms) {
	for (const end = Date.now() + ms; Date.now() < end;) { plugin.Render(); await sleep(4); }
	await sleep(30);
}
const commands = () => requests.filter(r => r.Command).map(r => r.Command[1]);

async function start(type, animation) {
	mixers = {S123: status(type, animation)};
	const discovery = new plugin.DiscoveryService();
	discovery.Initialize();
	discovery.Update();
	await sleep(60);
	assert.equal(controllers.size, 1);
	globalThis.controller = [...controllers.values()][0];
	plugin.Initialize();
	requests = [];

	return discovery;
}

beforeEach(() => {
	latency = 0; requests = []; logs = []; controllers = new Map(); failWith = undefined;
	pixel = () => [255, 0, 16];
	Object.assign(globalThis, {
		LightingMode: "Canvas", forcedColor: "#009bde", colorLayout: "Zones", commandRate: "240", restoreOnExit: "true",
		service: {log: m => logs.push(m), getController: id => controllers.get(id), addController: c => controllers.set(c.id, c), announceController() {}},
		device: {log: m => logs.push(m), setName() {}, setSize: s => { layout = {size: s}; }, setControllableLeds: (names, points) => Object.assign(layout, {names, points}), color: (x, y) => pixel(x, y)},
	});
});

for (const [type, zones] of [["Mini", 11], ["Full", 25]]) {
	test(`${type}: valid layout, paints every zone once, then stays quiet`, async () => {
		await start(type);
		assert.equal(new Set(layout.names).size, layout.names.length);
		assert.equal(new Set(layout.points.map(String)).size, layout.points.length);
		assert.ok(layout.points.every(([x, y]) => x < layout.size[0] && y < layout.size[1]));

		await render(1000);
		assert.equal(commands().length, zones);
		assert.equal(new Set(commands().map(c => JSON.stringify(c))).size, zones);
		assert.ok(requests.filter(r => r.Command).every(r => r.Command[0] === "S123"));
		assert.deepEqual(commands().find(c => c.SetFaderColours), {SetFaderColours: ["A", "FF0010", "FF0010"]});
	});
}

test("only the zone that changed is resent", async () => {
	await start("Mini");
	await render(500);
	requests = [];
	pixel = (x, y) => (x === 8 && y === 7 ? [0, 255, 0] : [255, 0, 16]);
	await render(200);
	assert.deepEqual(commands(), [{SetButtonColours: ["Cough", "00FF00", null]}]);
});

test("constantly changing colours don't starve any zone", async () => {
	await start("Mini");
	let n = 0;
	pixel = () => [n++ % 256, 0, 0];
	await render(1000);
	assert.equal(new Set(commands().map(c => Object.keys(c)[0] + Object.values(c)[0][0])).size, 11);
});

test("sampler keeps its secondary colours", async () => {
	await start("Full");
	await render(1000);
	assert.deepEqual(commands().find(c => c.SetSampleColour), {SetSampleColour: ["SamplerSelectA", "FF0010", "222222", "333333"]});
});

test("built-in animation is switched off before painting", async () => {
	await start("Mini", "RainbowDark");
	await render(200);
	assert.deepEqual(commands()[0], {SetAnimationMode: "None"});
	assert.equal(commands().filter(c => c.SetAnimationMode).length, 1);
	assert.ok(commands().length > 1);
});

test("Forced and Single send one global colour; Zones repaints afterwards", async () => {
	await start("Mini");
	globalThis.LightingMode = "Forced";
	await render(200);
	assert.deepEqual(commands(), [{SetGlobalColour: "009BDE"}]);

	requests = [];
	Object.assign(globalThis, {LightingMode: "Canvas", colorLayout: "Single"});
	await render(200);
	assert.deepEqual(commands(), [{SetGlobalColour: "FF0010"}]);

	requests = [];
	globalThis.colorLayout = "Zones";
	await render(500);
	assert.equal(commands().length, 11);
});

test("backs off on errors, logs once, then recovers", async () => {
	await start("Mini");
	failWith = "Device S123 is not connected";
	await render(1000);
	assert.equal(requests.length, 1);
	failWith = undefined;
	await render(1700);
	assert.equal(commands().length, 11);
	assert.equal(logs.filter(l => l.includes("not connected")).length, 1);
});

test("exit restores the profile's colours, unless disabled", async () => {
	await start("Mini");
	plugin.Shutdown();
	await sleep(50);
	assert.deepEqual(commands(), [{LoadProfileColours: "Stream"}]);
	globalThis.restoreOnExit = "false";
	plugin.Shutdown();
	await sleep(50);
	assert.equal(commands().length, 1);
});

test("discovery adds each mixer only once", async () => {
	const discovery = await start("Mini");
	const added = controllers.get("goxlr-S123");
	discovery.lastCheck = 0;
	discovery.Update();
	await sleep(50);
	assert.equal(controllers.get("goxlr-S123"), added);
});

test("Full: a moving effect repaints every zone several times a second", async () => {
	await start("Full");
	latency = 8;
	globalThis.commandRate = "150";
	let n = 0;
	pixel = x => [n++ % 256, x, 0];
	const from = Date.now();
	// SignalRGB draws about 30 frames a second.
	while (Date.now() - from < 2000) { plugin.Render(); await sleep(33); }
	const counts = {};
	for (const c of commands()) { const k = Object.keys(c)[0] + Object.values(c)[0][0]; counts[k] = (counts[k] || 0) + 1; }
	const values = Object.values(counts);
	console.log(`repaints per zone in 2s: ${Math.min(...values)}-${Math.max(...values)}`);
	assert.equal(values.length, 25);
	assert.ok(Math.min(...values) >= 6);
	assert.ok(Math.max(...values) - Math.min(...values) <= 1);
});

test("the command limit is respected", async () => {
	await start("Full");
	globalThis.commandRate = "30";
	let n = 0;
	pixel = () => [n++ % 256, 0, 0];
	await render(1000);
	assert.ok(commands().length <= 36, `${commands().length} commands`);
});
