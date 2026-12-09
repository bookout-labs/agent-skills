#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

function selfTest() {
	const dir = mkdtempSync(resolve(tmpdir(), "perf-probe-"));
	const put = (path, value) =>
		write(dir, path, typeof value === "string" ? value : json(value));
	const invoke = (...args) => execute(["--dir", dir, ...args]);
	const git = (...args) =>
		command(dir, "git", ["-c", "core.hooksPath=/dev/null", ...args]);
	const check = (status, ...args) => {
		const result = invoke(...args);
		assert.equal(
			result.status,
			status,
			result.error ?? result.report?.failures.join("\n"),
		);
		return result.report;
	};
	const plan = {
		Plan: {
			"Shared Hit Blocks": 2,
			"Shared Read Blocks": 1,
			Plans: [
				{ Plans: [{ "Parent Relationship": "SubPlan", "Actual Loops": 2 }] },
			],
		},
		JIT: { Functions: 0 },
	};
	const trace = {
		status: 200,
		driverCalls: 5,
		gzipBytes: 20,
		rawBytes: 30,
		plans: [plan],
	};
	const config = {
		bundle: {
			files: [
				{
					path: "dist/worker.js",
					maxRawBytes: 200,
					maxGzipBytes: 60,
					requireMinified: true,
				},
			],
		},
		shards: {
			timings: "timings.json",
			include: ["engine/**/*.test.ts"],
			exclude: ["engine/copy-*"],
			shardCount: 2,
			maxSpreadMs: 0,
			maxUntrackedFiles: 0,
		},
		routes: {
			command: [process.execPath, "adapter.mjs"],
			sharedWatchPaths: ["engine/core/**"],
			groups: Object.fromEntries(
				["deals", "home"].map((name) => [
					name,
					{
						watchPaths: [`engine/${name}/**`],
						routes: {
							list: {
								maxDriverCalls: 5,
								maxGzipBytes: 20,
								requireJitOff: true,
								maxSharedBuffers: 3,
								maxSubplanLoops: 2,
							},
						},
					},
				]),
			),
		},
		static: { codeProbe: { path: "static.mjs", probes: ["P15"] } },
		baselineHeadroom: { rawBytes: 5 },
	};
	const bundle = `const x=${"x".repeat(100)}`;
	const timings = {
		milliseconds: { "engine/a.test.ts": 10, "engine/b.test.ts": 5 },
		typeCheckWeight: 5,
	};
	try {
		put(".perf-audit.json", config);
		put("dist/worker.js", bundle);
		put("timings.json", timings);
		for (const file of [
			"engine/a.test.ts",
			"engine/b.test.ts",
			"engine/copy-skip.test.ts",
		])
			put(file, "");
		put(
			"adapter.mjs",
			`import {readFileSync} from "node:fs";
			const trace = JSON.parse(readFileSync("trace.json"));
			console.log(JSON.stringify(Object.fromEntries(process.argv.at(-1).split(",").map(group => [group, {list: trace}]))));`,
		);
		put(
			"static.mjs",
			"console.log(JSON.stringify({summary:{total_findings:1,new_findings:0,baselined_count:1,probes_run:1,runtime_ms:999}}))",
		);
		put("trace.json", trace);
		check(0, "--mode", "full", "--markdown", "summary.md");
		check(0, "--write-baseline", "baseline.json");
		const baseline = readFileSync(resolve(dir, "baseline.json"), "utf8");
		check(0, "--baseline", "baseline.json", "--write-baseline", "copy.json");
		assert.equal(readFileSync(resolve(dir, "copy.json"), "utf8"), baseline);
		assert.match(
			readFileSync(resolve(dir, "summary.md"), "utf8"),
			/PASS.*\n[\s\S]*Routes.*buffers/,
		);
		put("dist/worker.js", bundle + "x".repeat(6));
		check(1, "--baseline", "baseline.json");
		for (const [source, metric] of [
			[bundle + "x".repeat(200), "rawBytes"],
			[
				bundle +
					"123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
				"gzipBytes",
			],
			["let x=1;\n".repeat(10), "minification"],
		]) {
			put("dist/worker.js", source);
			assert.match(
				check(1, "--checks", "bundle").failures.join(),
				new RegExp(metric),
			);
		}
		put("dist/worker.js", bundle);
		put("timings.json", { ...timings, typeCheckWeight: 0 });
		assert.match(check(1, "--checks", "shards").failures.join(), /spreadMs/);
		put("timings.json", timings);
		put("engine/c.test.ts", "");
		assert.match(
			check(1, "--checks", "shards").failures.join(),
			/untrackedFiles/,
		);
		put("trace.json", {
			...trace,
			driverCalls: 6,
			gzipBytes: 21,
			plans: [
				{
					JIT: { Functions: 1 },
					Plan: {
						...plan.Plan,
						"Shared Read Blocks": 40,
						Plans: [
							{
								Plans: [
									{ "Parent Relationship": "SubPlan", "Actual Loops": 400 },
								],
							},
						],
					},
				},
			],
		});
		const regressions = check(1, "--mode", "routes").failures.join();
		for (const metric of [
			"driverCalls",
			"gzipBytes",
			"jitFunctions",
			"totalSharedBuffers",
			"maxSubplanLoops",
		]) {
			assert.match(regressions, new RegExp(metric));
		}
		put("trace.json", { ...trace, status: 503, plans: [] });
		assert.match(check(1, "--mode", "routes").failures.join(), /status/);
		put("trace.json", {
			...trace,
			plans: [{ ...plan, Plan: { Filter: "private@example.test" } }],
		});
		check(2, "--mode", "routes");
		put("trace.json", trace);
		put(
			"static.mjs",
			"console.log(JSON.stringify({summary:{total_findings:1,new_findings:1,baselined_count:0,probes_run:1}})); process.exitCode=1",
		);
		check(1, "--checks", "static");

		git("init", "-q", "--template=");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgSign=false",
			"commit",
			"-qm",
			"base",
			"--allow-empty",
		);
		for (const [file, selected] of [
			["app/only.ts", []],
			["engine/deals/list.ts", ["deals"]],
			["engine/core/read.ts", ["deals", "home"]],
		]) {
			put(file, "");
			if (selected.length === 0) {
				put("trace.json", "{");
				assert.deepEqual(
					check(0, "--mode", "routes", "--changed").selectedGroups,
					selected,
				);
			}
			git("add", file);
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"commit.gpgSign=false",
				"commit",
				"-qm",
				"fixture",
			);
			const report = check(0, "--mode", "routes", "--diff", "HEAD^");
			assert.deepEqual(report.selectedGroups, selected);
			assert.equal(report.skipped, selected.length === 0);
			put("trace.json", trace);
		}
		put("invalid.json", '{"shards":true}');
		check(2, "--config", "invalid.json");
		check(2, "--mode", "invalid");
		put(
			"adapter.mjs",
			'console.error("Fixture setup failed"); process.exitCode = 2;',
		);
		const result = invoke("--mode", "routes");
		assert.equal(result.status, 2);
		assert.match(result.error, /Fixture setup failed/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const modes = {
	fast: ["bundle", "shards"],
	routes: ["routes", "plans"],
	full: ["bundle", "shards", "routes", "plans", "static"],
};

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const readJson = (dir, file) =>
	JSON.parse(readFileSync(resolve(dir, file), "utf8"));
const list = (value) => [...new Set(value.split(","))];

function write(dir, file, content) {
	const path = resolve(dir, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function command(dir, executable, args, allowed = [0]) {
	const result = spawnSync(executable, args, {
		cwd: dir,
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	if (!allowed.includes(result.status)) {
		const stderr = result.stderr?.trim().slice(0, 2000);
		throw new Error(
			`${executable} failed (${result.error?.code ?? result.status ?? result.signal})${stderr ? `\n${stderr}` : ""}`,
		);
	}
	return result.stdout;
}

function object(value, label, keys) {
	assert(
		value && typeof value === "object" && !Array.isArray(value),
		`Invalid ${label}`,
	);
	if (keys)
		assert(
			Object.keys(value).every((key) => keys.includes(key)),
			`Unexpected field in ${label}`,
		);
	return value;
}

function integer(value, label) {
	assert(Number.isSafeInteger(value) && value >= 0, `Invalid ${label}`);
	return value;
}

function strings(values, label) {
	assert(
		Array.isArray(values) &&
			values.every((value) => typeof value === "string" && value),
		`Invalid ${label}`,
	);
	return values;
}

// Match repository paths with *, ** and ? on Node 20, where fs.globSync is unavailable.
function glob(pattern) {
	const expression = pattern
		.split(/(\*\*\/|\*\*|\*|\?)/)
		.map((part) => {
			switch (part) {
				case "**/":
					return "(?:.*/)?";
				case "**":
					return ".*";
				case "*":
					return "[^/]*";
				case "?":
					return "[^/]";
				default:
					return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			}
		})
		.join("");
	return new RegExp(`^${expression}$`);
}

function matching(patterns) {
	const expressions = patterns.map(glob);
	return (file) => expressions.some((regex) => regex.test(file));
}

function* files(dir, relative, exclude) {
	for (const entry of readdirSync(resolve(dir, relative), {
		withFileTypes: true,
	})) {
		const path = relative ? `${relative}/${entry.name}` : entry.name;
		if (exclude(path)) continue;
		if (entry.isDirectory()) yield* files(dir, path, exclude);
		if (entry.isFile()) yield path;
	}
}

function testFiles(dir, patterns, excludes) {
	const exclude = matching(excludes);
	const names = new Set();
	for (const pattern of patterns) {
		const wildcard = pattern.search(/[?*]/);
		const prefix = pattern.slice(
			0,
			wildcard === -1 ? pattern.length : wildcard,
		);
		const root = prefix
			.slice(0, prefix.lastIndexOf("/") + 1)
			.replace(/\/$/, "");
		const include = glob(pattern);
		for (const file of files(dir, root, exclude)) {
			if (include.test(file)) names.add(file);
		}
	}
	return [...names].sort();
}

function bound(failures, label, actual, limit) {
	if (limit !== undefined && actual > integer(limit, `${label} budget`)) {
		failures.push(`${label} ${actual} exceeds ${limit}`);
	}
}

function bundle(dir, config, failures) {
	assert(
		Array.isArray(config.files) && config.files.length,
		"Invalid bundle files",
	);
	return config.files.map((file) => {
		const bytes = readFileSync(resolve(dir, file.path));
		const rawBytes = bytes.length;
		const gzipBytes = gzipSync(bytes, { level: 9 }).length;
		const newlines = bytes.reduce(
			(total, byte) => total + Number(byte === 10),
			0,
		);
		const averageLineBytes = Math.floor(
			rawBytes / Math.max(1, newlines + Number(bytes.at(-1) !== 10)),
		);
		for (const [name, value, limit] of [
			["rawBytes", rawBytes, file.maxRawBytes],
			["gzipBytes", gzipBytes, file.maxGzipBytes],
		])
			bound(failures, `${file.path} ${name}`, value, integer(limit, name));
		assert(
			file.requireMinified === undefined ||
				typeof file.requireMinified === "boolean",
			"Invalid requireMinified",
		);
		if (file.requireMinified && (rawBytes === 0 || averageLineBytes < 80)) {
			failures.push(
				`${file.path} minification failed (${averageLineBytes} average bytes per line)`,
			);
		}
		const report = { path: file.path, rawBytes, gzipBytes, averageLineBytes };
		if (file.metafile && existsSync(resolve(dir, file.metafile))) {
			const { inputs, outputs } = readJson(dir, file.metafile);
			report.metafile = {
				inputs: Object.keys(object(inputs, "metafile inputs")).length,
				outputs: Object.keys(object(outputs, "metafile outputs")).length,
			};
		}
		return report;
	});
}

function shards(dir, config, failures) {
	const timing = readJson(dir, config.timings);
	const durations = object(timing.milliseconds, "shard timings");
	const samples = Object.values(durations).map((value) =>
		integer(value, "test duration"),
	);
	const estimate = Math.max(
		1,
		Math.round(samples.reduce((sum, ms) => sum + ms, 0) / samples.length) || 0,
	);
	const shardCount = integer(config.shardCount, "shard count");
	assert(shardCount > 0, "Empty shard matrix");
	const initial = config.initialWeights ??
		timing.initialWeights ?? [
			config.typeCheckWeight ?? timing.typeCheckWeight ?? 0,
		];
	assert(
		Array.isArray(initial) && initial.length <= shardCount,
		"Invalid initial shard weights",
	);
	const weights = Array.from({ length: shardCount }, (_, index) =>
		integer(initial[index] ?? 0, "initial shard weight"),
	);
	const names = testFiles(
		dir,
		strings(config.include, "test globs"),
		strings(config.exclude ?? [], "excluded globs"),
	);
	assert(names.length > 0, "No tests matched the configured shard globs");
	const untrackedFiles = names.filter(
		(file) => !Object.hasOwn(durations, file),
	).length;
	// Keep the CI scheduler's LPT ordering, including its first-shard tie break.
	for (const ms of names
		.map((name) => durations[name] ?? estimate)
		.sort((a, b) => b - a)) {
		weights[weights.indexOf(Math.min(...weights))] += ms;
	}
	const spreadMs = Math.max(...weights) - Math.min(...weights);
	bound(
		failures,
		"Shard spreadMs",
		spreadMs,
		integer(config.maxSpreadMs, "maxSpreadMs"),
	);
	bound(
		failures,
		"Shard untrackedFiles",
		untrackedFiles,
		integer(config.maxUntrackedFiles, "maxUntrackedFiles"),
	);
	return { weights, spreadMs, untrackedFiles };
}

function changedPaths(dir, options) {
	const git = (...args) =>
		command(dir, "git", args).split("\0").filter(Boolean);
	if (options.diff !== undefined) {
		return git(
			"diff",
			"--no-renames",
			"--name-only",
			"-z",
			"--end-of-options",
			`${options.diff}^{commit}`,
			"HEAD",
			"--",
		);
	}
	return [
		...git("diff", "--no-renames", "--name-only", "-z", "HEAD", "--"),
		...git("ls-files", "--others", "--exclude-standard", "-z"),
	];
}

function selectedGroups(dir, options, config) {
	const groups = object(config.groups, "route groups");
	const names = Object.keys(groups);
	assert(
		names.length && names.every((name) => /^[a-z][a-z0-9-]*$/.test(name)),
		"Invalid group names",
	);
	const requested = options.groups ? list(options.groups) : names;
	assert(
		requested.every((group) => Object.hasOwn(groups, group)),
		"Unknown route group",
	);
	const shared = matching(
		strings(config.sharedWatchPaths ?? [], "shared watch paths"),
	);
	const watches = requested.map((name) => ({
		name,
		matches: matching(strings(groups[name].watchPaths, "watch paths")),
	}));
	if (options.diff === undefined && !options.changed) return requested;
	const changes = changedPaths(dir, options);
	return changes.some(shared)
		? requested
		: watches
				.filter(({ matches }) => changes.some(matches))
				.map(({ name }) => name);
}

const nodeFields = [
	"Shared Hit Blocks",
	"Shared Read Blocks",
	"Parent Relationship",
	"Actual Loops",
	"Plans",
];
const relationships = [
	"Outer",
	"Inner",
	"Subquery",
	"Member",
	"InitPlan",
	"SubPlan",
];

function planNode(value) {
	const node = object(value, "plan node", nodeFields);
	const children = node.Plans ?? [];
	assert(Array.isArray(children), "Invalid child plans");
	const relationship = node["Parent Relationship"];
	assert(
		relationship === undefined || relationships.includes(relationship),
		"Invalid plan relationship",
	);
	const loops = integer(node["Actual Loops"] ?? 0, "Actual Loops");
	const childLoops = children.map((child) => planNode(child).maxSubplanLoops);
	return {
		totalSharedBuffers:
			integer(node["Shared Hit Blocks"] ?? 0, "Shared Hit Blocks") +
			integer(node["Shared Read Blocks"] ?? 0, "Shared Read Blocks"),
		maxSubplanLoops: Math.max(
			relationship === "SubPlan" || relationship === "InitPlan" ? loops : 0,
			...childLoops,
		),
	};
}

function planMetrics(value) {
	const plan = object(value, "EXPLAIN plan", ["Plan", "JIT", "fingerprint"]);
	const fingerprint = plan.fingerprint;
	assert(
		fingerprint === undefined ||
			(typeof fingerprint === "string" && /^[0-9a-f]{64}$/.test(fingerprint)),
		"Invalid SQL fingerprint",
	);
	const jit = object(plan.JIT ?? {}, "JIT", ["Functions"]);
	return {
		...(fingerprint && { fingerprint }),
		...planNode(plan.Plan),
		jitFunctions: integer(jit.Functions ?? 0, "JIT Functions"),
	};
}

function routeMetrics(value) {
	const route = object(value, "route metrics", [
		"status",
		"driverCalls",
		"callsByLogin",
		"gzipBytes",
		"rawBytes",
		"plans",
		"identityReads",
		"r2Calls",
		"r2InsideTransaction",
	]);
	assert(Array.isArray(route.plans), "Invalid route plans");
	const callsByLogin = Object.fromEntries(
		Object.entries(
			object(route.callsByLogin ?? {}, "driver call breakdown", [
				"auth",
				"read",
				"writer",
				"portal",
			]),
		).map(([login, count]) => [login, integer(count, "driver call count")]),
	);
	const driverCalls = integer(route.driverCalls, "driverCalls");
	assert(
		!route.callsByLogin ||
			Object.values(callsByLogin).reduce((sum, count) => sum + count, 0) ===
				driverCalls,
		"Driver call breakdown does not sum to total",
	);
	return {
		status: integer(route.status, "status"),
		driverCalls,
		callsByLogin,
		gzipBytes: integer(route.gzipBytes, "gzipBytes"),
		rawBytes: integer(route.rawBytes, "rawBytes"),
		...Object.fromEntries(
			["identityReads", "r2Calls", "r2InsideTransaction"]
				.filter((key) => Object.hasOwn(route, key))
				.map((key) => [key, integer(route[key], key)]),
		),
		plans: route.plans.map(planMetrics),
	};
}

function routeChecks(dir, config, report, checks) {
	const [executable, ...args] = strings(config.command, "adapter command");
	assert(executable, "Empty adapter command");
	const selected = report.selectedGroups;
	const stdout = command(dir, executable, [
		...args,
		"--groups",
		selected.join(","),
	]);
	let data;
	try {
		data = JSON.parse(stdout);
	} catch {
		throw new Error("Route adapter did not return valid JSON");
	}
	const trace = object(data, "adapter groups", selected);
	return selected.flatMap((group) => {
		const budgets = object(config.groups[group].routes, "route budgets");
		const results = object(
			trace[group],
			"adapter routes",
			Object.keys(budgets),
		);
		assert(Object.keys(budgets).length > 0, "Empty route group");
		return Object.entries(budgets).map(([name, budget]) => {
			object(budget, "route budget");
			const label = `${group}/${name}`;
			const metrics = routeMetrics(results[name]);
			const status = integer(budget.status ?? 200, "expected status");
			if (metrics.status !== status)
				report.failures.push(
					`${label} status ${metrics.status}, expected ${status}`,
				);
			if (checks.includes("routes")) {
				bound(
					report.failures,
					`${label} driverCalls`,
					metrics.driverCalls,
					integer(budget.maxDriverCalls, "maxDriverCalls"),
				);
				bound(
					report.failures,
					`${label} gzipBytes`,
					metrics.gzipBytes,
					integer(budget.maxGzipBytes, "maxGzipBytes"),
				);
				bound(
					report.failures,
					`${label} rawBytes`,
					metrics.rawBytes,
					budget.maxRawBytes,
				);
				for (const key of ["identityReads", "r2Calls", "r2InsideTransaction"]) {
					if (
						budget[key] !== undefined &&
						metrics[key] !== integer(budget[key], key)
					) {
						report.failures.push(
							`${label} ${key} ${metrics[key]}, expected ${budget[key]}`,
						);
					}
				}
			}
			if (checks.includes("plans") && metrics.status === status) {
				assert(metrics.plans.length, `No EXPLAIN plans for ${label}`);
				assert(
					budget.requireJitOff === undefined ||
						typeof budget.requireJitOff === "boolean",
					"Invalid requireJitOff",
				);
				for (const [index, plan] of metrics.plans.entries()) {
					const query = `${label} plan ${index + 1}`;
					bound(
						report.failures,
						`${query} totalSharedBuffers`,
						plan.totalSharedBuffers,
						integer(budget.maxSharedBuffers, "maxSharedBuffers"),
					);
					bound(
						report.failures,
						`${query} maxSubplanLoops`,
						plan.maxSubplanLoops,
						integer(budget.maxSubplanLoops, "maxSubplanLoops"),
					);
					if (budget.requireJitOff)
						bound(
							report.failures,
							`${query} jitFunctions`,
							plan.jitFunctions,
							0,
						);
				}
			}
			return { group, name, ...metrics };
		});
	});
}

function staticCheck(dir, config, options, failures) {
	const probe = object(config.codeProbe, "code probe");
	const scope =
		options.diff !== undefined
			? ["--diff", options.diff]
			: options.changed
				? ["--changed"]
				: ["--all"];
	const args = [
		probe.path,
		"--dir",
		dir,
		...scope,
		"--probes",
		strings(probe.probes, "probe IDs").join(","),
	];
	if (probe.baseline) args.push("--baseline", probe.baseline);
	const { summary } = JSON.parse(command(dir, process.execPath, args, [0, 1]));
	const metrics = Object.fromEntries(
		["total_findings", "new_findings", "baselined_count", "probes_run"].map(
			(key) => [key, integer(summary[key], key)],
		),
	);
	bound(failures, "Static new_findings", metrics.new_findings, 0);
	return metrics;
}

function planMax(route, metric) {
	return Math.max(0, ...route.plans.map((plan) => plan[metric]));
}

function snapshot(report) {
	const metrics = {};
	for (const file of report.bundle ?? []) {
		for (const key of ["rawBytes", "gzipBytes"])
			metrics[`bundle/${file.path}/${key}`] = file[key];
	}
	if (report.shards) {
		for (const key of ["spreadMs", "untrackedFiles"])
			metrics[`shards/${key}`] = report.shards[key];
	}
	for (const route of report.routes ?? []) {
		const prefix = `routes/${route.group}/${route.name}`;
		for (const key of ["driverCalls", "gzipBytes", "rawBytes"])
			metrics[`${prefix}/${key}`] = route[key];
		for (const key of ["totalSharedBuffers", "maxSubplanLoops", "jitFunctions"])
			metrics[`${prefix}/${key}`] = planMax(route, key);
	}
	if (report.static)
		metrics["static/new_findings"] = report.static.new_findings;
	return { version: 1, metrics };
}

function compareBaseline(dir, file, config, current, failures) {
	const baseline = object(readJson(dir, file), "baseline");
	assert(baseline.version === 1, "Unsupported baseline version");
	const previous = object(baseline.metrics, "baseline metrics");
	const headroom = object(config.baselineHeadroom ?? {}, "baseline headroom");
	for (const [key, measured] of Object.entries(current.metrics)) {
		if (!Object.hasOwn(previous, key)) continue;
		const allowance = integer(
			headroom[key] ?? headroom[key.split("/").at(-1)] ?? 0,
			"baseline headroom",
		);
		bound(
			failures,
			`Baseline ${key}`,
			measured,
			integer(previous[key], "baseline value") + allowance,
		);
	}
}

function markdown(report, status) {
	const rows = [
		...(report.bundle?.map((file) => [
			"Bundle",
			file.path,
			`${file.rawBytes} raw bytes, ${file.gzipBytes} gzip bytes`,
		]) ?? []),
		...(report.shards
			? [
					[
						"Shards",
						"Engine",
						`${report.shards.spreadMs} ms spread, ${report.shards.untrackedFiles} untracked tests`,
					],
				]
			: []),
		...(report.skipped
			? [["Routes", "Skipped", "No watched files changed"]]
			: []),
		...(report.routes?.map((route) => [
			"Routes",
			`${route.group}/${route.name}`,
			`HTTP ${route.status}, ${route.driverCalls} calls, ${route.gzipBytes} gzip bytes, ${planMax(route, "totalSharedBuffers")} shared buffers, ${planMax(route, "jitFunctions")} JIT functions`,
		]) ?? []),
		...(report.static
			? [["Static", "Code probe", `${report.static.new_findings} new findings`]]
			: []),
	];
	return [
		`## Performance audit — ${status ? "FAIL" : "PASS"}`,
		"",
		"| Check | Target | Measurement |",
		"| --- | --- | --- |",
		...rows.map(
			(row) =>
				`| ${row.map((cell) => cell.replaceAll("|", "\\|").replace(/[\r\n]/g, " ")).join(" | ")} |`,
		),
		...report.failures.map((failure) => `\n- ${failure}`),
		"",
	].join("\n");
}

function auditScope(dir, options) {
	const mode = options.mode ?? "fast";
	assert(Object.hasOwn(modes, mode), "Expected --mode fast, routes or full");
	const checks = options.checks ? list(options.checks) : modes[mode];
	assert(
		checks.every((check) => modes.full.includes(check)),
		"Unknown check",
	);
	assert(
		options.diff === undefined || !options.changed,
		"Use either --diff or --changed",
	);
	const wantsRoutes = checks.includes("routes") || checks.includes("plans");
	assert(!options.groups || wantsRoutes, "--groups requires routes or plans");
	const outputs = [options.out, options.markdown, options["write-baseline"]]
		.filter(Boolean)
		.map((file) => resolve(dir, file));
	assert(
		new Set(outputs).size === outputs.length &&
			!outputs.includes(resolve(dir, options.config ?? ".perf-audit.json")),
		"Output paths must be distinct from each other and the config",
	);

	return { checks, wantsRoutes };
}

function audit(options) {
	const dir = resolve(options.dir ?? ".");
	const { checks, wantsRoutes } = auditScope(dir, options);
	const config = object(
		readJson(dir, options.config ?? ".perf-audit.json"),
		"config",
	);
	const report = { skipped: false, selectedGroups: [], failures: [] };
	if (wantsRoutes) {
		const routes = object(config.routes, "routes config");
		report.selectedGroups = selectedGroups(dir, options, routes);
		report.skipped = report.selectedGroups.length === 0;
		if (!report.skipped)
			report.routes = routeChecks(dir, routes, report, checks);
	}
	if (checks.includes("bundle"))
		report.bundle = bundle(
			dir,
			object(config.bundle, "bundle config"),
			report.failures,
		);
	if (checks.includes("shards"))
		report.shards = shards(
			dir,
			object(config.shards, "shard config"),
			report.failures,
		);
	if (checks.includes("static") && config.static?.codeProbe)
		report.static = staticCheck(dir, config.static, options, report.failures);
	const current = snapshot(report);
	if (options.baseline && Object.keys(current.metrics).length)
		compareBaseline(dir, options.baseline, config, current, report.failures);
	const status = Number(report.failures.length > 0);
	if (
		!status &&
		options["write-baseline"] &&
		Object.keys(current.metrics).length
	)
		write(dir, options["write-baseline"], json(current));
	if (options.out) write(dir, options.out, json(report));
	if (options.markdown) write(dir, options.markdown, markdown(report, status));
	return { status, report };
}

function execute(args) {
	try {
		const { values } = parseArgs({
			args,
			options: {
				...Object.fromEntries(
					[
						"dir",
						"config",
						"mode",
						"checks",
						"diff",
						"groups",
						"baseline",
						"write-baseline",
						"out",
						"markdown",
					].map((key) => [key, { type: "string" }]),
				),
				changed: { type: "boolean" },
				"self-test": { type: "boolean" },
			},
		});
		if (values["self-test"]) {
			selfTest();
			return { status: 0, selfTest: true };
		}
		return audit(values);
	} catch (error) {
		return { status: 2, error: error.message };
	}
}

const result = execute(process.argv.slice(2));
if (result.error) process.stderr.write(`Performance audit: ${result.error}\n`);
if (result.selfTest)
	process.stdout.write("Performance audit self-test passed\n");
if (result.report) {
	process.stdout.write(markdown(result.report, result.status));
}
process.exitCode = result.status;
