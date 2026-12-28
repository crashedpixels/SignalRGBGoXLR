// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 crashedpixels
//
// SignalRGB plugin for the TC-Helicon GoXLR and GoXLR Mini.
// Sends colours to the GoXLR Utility daemon's local HTTP API; it never touches USB itself.
// https://github.com/GoXLR-on-Linux/goxlr-utility

// Change this if you run goxlr-daemon with a different --http-port.
const API_URL = "http://127.0.0.1:14564/api/command";

export function Name() { return "GoXLR"; }
export function Version() { return "0.2.0"; }
export function Type() { return "network"; }
export function Publisher() { return "Community"; }
export function Size() { return [1, 1]; }
export function DefaultPosition() { return [10, 10]; }
export function DefaultScale() { return 8.0; }

/* global
controller:readonly
device:readonly
service:readonly
XMLHttpRequest:readonly
LightingMode:readonly
forcedColor:readonly
colorLayout:readonly
commandRate:readonly
restoreOnExit:readonly
*/
export function ControllableParameters() {
	return [
		{property: "LightingMode", group: "lighting", label: "Lighting Mode", type: "combobox", values: ["Canvas", "Forced"], default: "Canvas"},
		{property: "forcedColor", group: "lighting", label: "Forced Color", min: "0", max: "360", type: "color", default: "#009bde"},
		{property: "colorLayout", group: "lighting", label: "Color Layout", description: "Zones lets effects sweep across the mixer. Single uses one averaged color for the whole mixer.", type: "combobox", values: ["Zones", "Single"], default: "Zones"},
		{property: "commandRate", group: "settings", label: "Max Commands Per Second", description: "Higher makes sweeps smoother. Lower this if the mixer's own controls feel slow.", type: "number", min: "10", max: "240", step: "10", default: "150"},
		{property: "restoreOnExit", group: "settings", label: "Restore Profile Colors On Exit", type: "boolean", default: "true"},
	];
}

const HTTP_TIMEOUT_MS = 2000;
const RETRY_MS = 2000;          // pause after a failed request
const STATUS_MS = 10000;        // re-check profile/animation and repaint
const DISCOVERY_MS = 5000;
const MAX_IN_FLIGHT = 4;         // the daemon runs commands one at a time; this keeps it fed
const BLACK = "000000";

// ---------------------------------------------------------------- daemon API

// Calls done(error, response) exactly once. The daemon reports failures as
// HTTP 200 with {"Error": "..."}.
function request(body, done) {
	let finished = false;
	const finish = (error, response) => {
		if (finished) { return; }
		finished = true;
		done(error, response);
	};

	try {
		const xhr = new XMLHttpRequest();
		xhr.open("POST", API_URL, true);
		xhr.timeout = HTTP_TIMEOUT_MS;
		xhr.setRequestHeader("Content-Type", "application/json");
		xhr.ontimeout = () => finish("timed out");
		xhr.onerror = () => finish("could not connect");
		xhr.onreadystatechange = () => {
			if (xhr.readyState !== 4) { return; }

			if (xhr.status !== 200) {
				finish(xhr.status ? `HTTP ${xhr.status}` : "could not connect");

				return;
			}

			let response;

			try {
				response = JSON.parse(xhr.responseText);
			} catch (e) {
				finish("invalid response");

				return;
			}
			finish(response && response.Error ? response.Error : undefined, response);
		};
		xhr.send(JSON.stringify(body));
	} catch (e) {
		finish(String(e));
	}
}

// ---------------------------------------------------------------- zones

// Each zone is one daemon command. `leds` are canvas points; `command` receives one
// RRGGBB string per LED. Points follow the full GoXLR's panel; the Mini's are approximate.
function buildZones(isMini, lighting) {
	const zones = [];
	const add = (leds, command) => zones.push({leds, command, want: undefined, sent: undefined, order: 0, busy: false});

	// Colour two is left alone (null) so muted / inactive buttons keep their own look.
	const button = (name, x, y, id) => add([[name, x, y]], c => ({SetButtonColours: [id, c, null]}));

	["A", "B", "C", "D"].forEach((fader, i) => {
		const n = i + 1;
		const x = i * 2;
		add([[`Fader ${n} Top`, x, 2], [`Fader ${n} Bottom`, x, 5]], (top, bottom) => ({SetFaderColours: [fader, top, bottom]}));
		button(`Fader ${n} Mute`, x, 7, `Fader${n}Mute`);

		if (!isMini) {
			add([[`Screen ${n}`, x, 0]], c => ({SetSimpleColour: [`Scribble${n}`, c]}));
		}
	});

	const right = isMini ? 8 : 14;
	button("Bleep", right, 5, "Bleep");
	button("Cough", right, 7, "Cough");
	add([["Logo X", isMini ? 8 : 11, 0]], c => ({SetSimpleColour: ["Accent", c]}));

	if (isMini) { return zones; }

	add([["Effect Presets", 8, 2]], c => ({SetButtonGroupColours: ["EffectSelector", c, null]}));
	add([["Effect Buttons", 14, 2]], c => ({SetButtonGroupColours: ["EffectTypes", c, null]}));

	// Encoder colours are [inactive side, active side, dial]. Pitch and Gender are
	// centred, so both sides are lit. This matches the daemon's own global colour.
	["Pitch", "Gender"].forEach((name, i) => add([[`${name} Knob`, 12, 1 + i * 2]], c => ({SetEncoderColour: [name, c, c, c]})));
	["Reverb", "Echo"].forEach((name, i) => add([[`${name} Knob`, 10, 1 + i * 2]], c => ({SetEncoderColour: [name, BLACK, c, c]})));

	["A", "B", "C"].forEach((bank, i) => {
		const id = `SamplerSelect${bank}`;
		const original = lighting.sampler[id].colours;
		add([[`Sampler ${bank}`, 8, 5 + i]], c => ({SetSampleColour: [id, c, original.colour_two, original.colour_three]}));
	});
	button("Sampler Clear", 11, 6, "SamplerClear");

	// Left to right, so a repaint travels across the mixer instead of jumping around.
	return zones.sort((a, b) => a.leds[0][1] - b.leds[0][1]);
}

// ---------------------------------------------------------------- colour helpers

function toHex(rgb) {
	return rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("").toUpperCase();
}

function average(colors) {
	return [0, 1, 2].map(i => colors.reduce((sum, c) => sum + c[i], 0) / colors.length);
}

function ledColor(led) {
	return device.color(led[1], led[2]);
}

// ---------------------------------------------------------------- device

let mixer;

class Mixer {
	constructor(info) {
		this.serial = info.serial;
		this.zones = buildZones(info.isMini, info.lighting);
		this.leds = [].concat(...this.zones.map(zone => zone.leds)); // SignalRGB has no flatMap
		this.useSingle = true;
		this.single = {want: undefined, sent: undefined};
		this.profile = info.profile;
		this.animated = false;
		this.inFlight = 0;
		this.order = 0;
		this.budget = 0;
		this.budgetAt = 0;
		this.retryAt = 0;
		this.statusAt = 0;
		this.lastError = undefined;
	}

	// Forget what was sent, so everything is painted again.
	invalidate() {
		this.single.sent = undefined;
		for (const zone of this.zones) { zone.sent = undefined; }
	}

	send(body, onSuccess, onDone = () => {}) {
		this.inFlight++;
		request(body, (error, response) => {
			this.inFlight--;
			onDone();

			if (error) {
				if (error !== this.lastError) { device.log(`GoXLR Utility: ${error}`); }
				this.lastError = error;
				this.retryAt = Date.now() + RETRY_MS;
				this.statusAt = 0;

				return;
			}

			this.lastError = undefined;
			onSuccess(response);
		});
	}

	command(command, onSuccess, onDone) {
		this.send({Command: [this.serial, command]}, onSuccess, onDone);
	}

	// Loading a profile or replugging the mixer replaces our colours, so repaint regularly.
	refresh() {
		this.send("GetStatus", response => {
			const status = response.Status.mixers[this.serial];

			if (!status) {
				this.retryAt = Date.now() + RETRY_MS;

				return;
			}
			this.statusAt = Date.now();
			this.profile = status.profile_name;
			// Built-in animations override colours, so they have to be off while we paint.
			this.animated = status.lighting.animation.supported && status.lighting.animation.mode !== "None";
			this.invalidate();
		});
	}

	render() {
		const single = LightingMode === "Forced" || colorLayout === "Single";

		if (LightingMode === "Forced") {
			this.single.want = forcedColor.replace("#", "").toUpperCase();
		} else if (single) {
			this.single.want = toHex(average(this.leds.map(ledColor)));
		} else {
			for (const zone of this.zones) { zone.want = zone.leds.map(led => toHex(ledColor(led))); }
		}
		this.useSingle = single;
		this.pump();
	}

	// Sends whatever is due. Runs every frame and again as each command completes, always
	// using the newest frame's colours.
	pump() {
		const now = Date.now();
		this.budget = Math.min(MAX_IN_FLIGHT, this.budget + (now - this.budgetAt) * Number(commandRate) / 1000);
		this.budgetAt = now;

		if (now < this.retryAt) { return; }

		if (now - this.statusAt >= STATUS_MS || this.animated) {
			if (this.inFlight > 0) { return; }

			if (this.animated) {
				this.command({SetAnimationMode: "None"}, () => { this.animated = false; });
			} else {
				this.refresh();
			}

			return;
		}

		while (this.budget >= 1 && this.inFlight < MAX_IN_FLIGHT && (this.useSingle ? this.paintSingle() : this.paintZone())) {
			this.budget--;
		}
	}

	paintSingle() {
		const color = this.single.want;

		if (this.single.sent === color || this.inFlight > 0) { return false; }
		this.command({SetGlobalColour: color}, () => {
			this.invalidate();
			this.single.sent = color;
			this.pump();
		});

		return true;
	}

	// Paint the changed zone that has waited longest, so every zone gets a turn.
	paintZone() {
		let zone;

		for (const z of this.zones) {
			if (!z.busy && z.want.join() !== z.sent && (!zone || z.order < zone.order)) { zone = z; }
		}

		if (!zone) { return false; }
		const colors = zone.want;
		zone.order = ++this.order;
		zone.busy = true;
		this.command(zone.command(...colors), () => {
			zone.sent = colors.join();
			this.single.sent = undefined;
			this.pump();
		}, () => { zone.busy = false; });

		return true;
	}

	// One command puts back the saved colours, button styles and animation.
	restore() {
		this.command({LoadProfileColours: this.profile}, () => {});
	}
}

export function Initialize() {
	mixer = new Mixer(controller);
	device.setName(controller.name);

	const width = Math.max(...mixer.leds.map(led => led[1])) + 1;
	const height = Math.max(...mixer.leds.map(led => led[2])) + 1;
	device.setSize([width, height]);
	device.setControllableLeds(mixer.leds.map(led => led[0]), mixer.leds.map(led => [led[1], led[2]]));
}

export function Render() {
	mixer.render();
}

export function Shutdown() {
	if (restoreOnExit === true || restoreOnExit === "true") { mixer.restore(); }
}

// ---------------------------------------------------------------- discovery

export function DiscoveryService() {
	this.IconUrl = "";
	this.lastCheck = 0;
	this.lastError = undefined;

	this.Initialize = function () {
		service.log("GoXLR: looking for GoXLR Utility");
	};

	this.Discovered = function () {};

	this.Update = function () {
		const now = Date.now();

		if (now - this.lastCheck < DISCOVERY_MS) { return; }
		this.lastCheck = now;

		request("GetStatus", (error, response) => {
			if (error) {
				if (error !== this.lastError) { service.log(`GoXLR: GoXLR Utility at ${API_URL}: ${error}`); }
				this.lastError = error;

				return;
			}
			this.lastError = undefined;

			for (const [serial, status] of Object.entries(response.Status.mixers)) {
				this.announce(serial, status);
			}
		});
	};

	this.announce = function (serial, status) {
		const id = `goxlr-${serial}`;

		if (service.getController(id) !== undefined) { return; }

		const isMini = status.hardware.device_type === "Mini";
		const found = {
			id,
			serial,
			isMini,
			name: isMini ? "GoXLR Mini" : "GoXLR",
			profile: status.profile_name,
			lighting: {sampler: status.lighting.sampler},
		};
		service.log(`GoXLR: found ${found.name}`);
		service.addController(found);
		service.announceController(found);
	};
}
