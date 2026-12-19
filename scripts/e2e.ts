// End-to-end verification for hermes-agent. Usage:
//   npx tsx scripts/e2e.ts           # local wrangler dev
//   BASE=https://hermes-agent.righttu.uk npx tsx scripts/e2e.ts
//
// Env is read from .env.e2e: CF_ACCESS_CLIENT_ID/SECRET (prod admin calls),
// FEISHU_APP_ID/SECRET/VERIFICATION_TOKEN[/ENCRYPT_KEY] (tenant registration),
// TEST_OPEN_ID/TEST_CHAT_ID (override fake ids for real chats on prod).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCipheriv, createHash, randomBytes } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));

function loadEnvFile(path: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		for (const line of readFileSync(path, "utf-8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq === -1) continue;
			out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
		}
	} catch {
		// .env.e2e may not exist yet
	}
	return out;
}

const env = { ...loadEnvFile(join(here, "..", ".env.e2e")), ...process.env };
const BASE = (env.BASE ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(BASE);
const PLATFORM = "feishu";
const APP_ID = env.FEISHU_APP_ID ?? "cli_e2e_local";
const OPEN_ID = env.TEST_OPEN_ID ?? "ou_e2e_local";
const CHAT_ID = env.TEST_CHAT_ID ?? "oc_e2e_local";

function adminHeaders(): Record<string, string> {
	if (isLocal) return {};
	return {
		"CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID ?? "",
		"CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET ?? "",
	};
}

const admin = (path: string, init: RequestInit = {}) =>
	fetch(`${BASE}${path}`, {
		...init,
		headers: { "Content-Type": "application/json", ...adminHeaders(), ...(init.headers ?? {}) },
	});

interface Row {
	name: string;
	ok: boolean | null; // null = skipped/blocked
	detail: string;
	ms?: number;
}
const rows: Row[] = [];
async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
	const started = Date.now();
	try {
		const detail = (await fn()) ?? "ok";
		rows.push({ name, ok: true, detail, ms: Date.now() - started });
		console.log(`  PASS ${name} (${Date.now() - started}ms) ${detail}`);
	} catch (error) {
		rows.push({ name, ok: false, detail: String(error), ms: Date.now() - started });
		console.log(`  FAIL ${name}: ${String(error)}`);
	}
}
function blocked(name: string, why: string): void {
	rows.push({ name, ok: null, detail: why });
	console.log(`  SKIP ${name}: ${why}`);
}
const assert: (cond: unknown, msg: string) => asserts cond = (cond, msg) => {
	if (!cond) throw new Error(msg);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function debugState(): Promise<Record<string, unknown>> {
	const res = await admin(`/admin/debug/state?platform=${PLATFORM}&appId=${APP_ID}&openId=${OPEN_ID}`);
	assert(res.ok, `debug/state ${res.status}`);
	return (await res.json()) as Record<string, unknown>;
}

async function waitTaskDone(timeoutMs: number, afterFinishedAt: number): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const state = await debugState();
		const result = state.lastTaskResult as Record<string, unknown> | null;
		if (!state.currentTask && state.queueLength === 0 && result && Number(result.finishedAt) >= afterFinishedAt) {
			return state;
		}
		if (Date.now() > deadline) throw new Error(`timed out waiting for task; state=${JSON.stringify(state)}`);
		await sleep(5000);
	}
}

async function runPrompt(prompt: string): Promise<Record<string, unknown>> {
	const before = await debugState();
	const baseline = Number((before.lastTaskResult as Record<string, unknown> | null)?.finishedAt ?? 0);
	const res = await admin("/admin/schedules", {
		method: "POST",
		body: JSON.stringify({ platform: PLATFORM, appId: APP_ID, openId: OPEN_ID, chatId: CHAT_ID, prompt, at: Date.now() }),
	});
	assert(res.ok, `addSchedule ${res.status}`);
	return waitTaskDone(10 * 60 * 1000, baseline + 1);
}

// Feishu event webhook: when an Encrypt Key is configured, the whole body is
// AES-256-CBC encrypted (key = sha256(encrypt_key), iv prepended) and signed
// with sha256(timestamp + nonce + encrypt_key + rawBody).
function postWebhook(payload: Record<string, unknown>): Promise<Response> {
	const raw = JSON.stringify(payload);
	const key = env.FEISHU_ENCRYPT_KEY;
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	let body = raw;
	if (key) {
		const timestamp = String(Math.floor(Date.now() / 1000));
		const nonce = randomBytes(8).toString("hex");
		const iv = randomBytes(16);
		const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
		const packed = Buffer.concat([iv, cipher.update(raw, "utf8"), cipher.final()]);
		body = JSON.stringify({ encrypt: packed.toString("base64") });
		headers["X-Lark-Request-Timestamp"] = timestamp;
		headers["X-Lark-Request-Nonce"] = nonce;
		headers["X-Lark-Signature"] = createHash("sha256").update(timestamp + nonce + key + body).digest("hex");
	}
	return fetch(`${BASE}/webhook/${PLATFORM}/${APP_ID}`, { method: "POST", headers, body });
}

function feishuEvent(eventId: string, text: string): Record<string, unknown> {
	return {
		schema: "2.0",
		header: {
			event_id: eventId,
			event_type: "im.message.receive_v1",
			token: env.FEISHU_VERIFICATION_TOKEN ?? "",
			create_time: String(Date.now()),
		},
		event: {
			sender: { sender_type: "user", sender_id: { open_id: OPEN_ID } },
			message: {
				chat_id: CHAT_ID,
				chat_type: "p2p",
				message_type: "text",
				content: JSON.stringify({ text }),
			},
		},
	};
}

console.log(`BASE=${BASE} (local=${isLocal}) tenant=${PLATFORM}:${APP_ID} user=${OPEN_ID}\n`);

await check("GET /health", async () => {
	const res = await fetch(`${BASE}/health`);
	assert(res.ok, `status ${res.status}`);
	const body = (await res.json()) as { ok?: boolean };
	assert(body.ok === true, "body.ok !== true");
});

if (isLocal) {
	blocked("admin 403 without Access", "local dev simulates ctx.access via access.dev — run against prod");
} else {
	await check("admin 403 without Access", async () => {
		const res = await fetch(`${BASE}/admin/tenants`);
		assert(res.status === 403 || res.status === 302, `expected 403/302 got ${res.status}`);
		return `status ${res.status}`;
	});
}

let inviteUrl = "";
await check("POST /admin/invites returns signed link", async () => {
	const res = await admin("/admin/invites", { method: "POST", body: "{}" });
	assert(res.ok, `status ${res.status}`);
	const body = (await res.json()) as { url?: string };
	assert(body.url, "no url in response");
	inviteUrl = body.url;
});

await check("invite link: valid -> 200 form, tampered -> 404", async () => {
	const token = inviteUrl.split("/invite/")[1] ?? "";
	const good = await fetch(`${BASE}/invite/${token}`);
	assert(good.ok, `valid token status ${good.status}`);
	const html = await good.text();
	assert(html.includes("<form"), "no form in invite page");
	const bad = await fetch(`${BASE}/invite/${token.slice(0, -2)}xx`);
	assert(bad.status === 404, `tampered token status ${bad.status}`);
});

const hasFeishu = Boolean(env.FEISHU_APP_ID && env.FEISHU_APP_SECRET && env.FEISHU_VERIFICATION_TOKEN);
let tenantRegistered = false;
if (!hasFeishu) {
	blocked("register Feishu tenant", "FEISHU_* missing from .env.e2e — not faking registration");
} else {
	await check("register Feishu tenant via POST /admin/tenants", async () => {
		const res = await admin("/admin/tenants", {
			method: "POST",
			body: JSON.stringify({
				platform: PLATFORM,
				app_id: env.FEISHU_APP_ID,
				app_secret: env.FEISHU_APP_SECRET,
				verification_token: env.FEISHU_VERIFICATION_TOKEN,
				encrypt_key: env.FEISHU_ENCRYPT_KEY ?? "",
				ecom_api_key: "ek_e2elocalmockkey0001",
				plan_tier: "enterprise",
			}),
		});
		const body = (await res.json()) as { ok?: boolean; error?: string };
		assert(res.ok && body.ok, `status ${res.status}: ${JSON.stringify(body)}`);
		tenantRegistered = true;
	});

	await check("GET /admin/tenants lists tenant (no secrets)", async () => {
		const res = await admin("/admin/tenants");
		const body = (await res.json()) as { tenants?: Record<string, unknown>[] };
		const found = (body.tenants ?? []).find((t) => t.appId === APP_ID);
		assert(found, "tenant missing from R2 index");
		assert(!JSON.stringify(body).includes(env.FEISHU_APP_SECRET ?? "\0"), "secret leaked in index");
	});

	await check("webhook url_verification", async () => {
		const res = await postWebhook({
			type: "url_verification",
			token: env.FEISHU_VERIFICATION_TOKEN,
			challenge: "e2e-challenge-123",
		});
		const body = (await res.json()) as { challenge?: string };
		assert(res.ok && body.challenge === "e2e-challenge-123", `status ${res.status}: ${JSON.stringify(body)}`);
		const bad = await postWebhook({ type: "url_verification", token: "wrong", challenge: "x" });
		assert(bad.status === 401, `wrong token status ${bad.status}`);
	});
}

let messageTaskDone: Promise<Record<string, unknown>> | null = null;
if (tenantRegistered) {
	await check("message event ACKs < 3s and enqueues", async () => {
		const started = Date.now();
		const res = await postWebhook(feishuEvent(`evt_e2e_${Date.now()}`, "Reply with exactly: ACK"));
		const ackMs = Date.now() - started;
		const body = (await res.json()) as Record<string, unknown>;
		assert(res.ok && body.enqueued, `status ${res.status}: ${JSON.stringify(body)}`);
		assert(ackMs < 3000, `ACK took ${ackMs}ms`);
		messageTaskDone = waitTaskDone(10 * 60 * 1000, Date.now());
		return `ack=${ackMs}ms`;
	});

	await check("duplicate event_id is a no-op", async () => {
		const eventId = `evt_dup_${Date.now()}`;
		const first = await postWebhook(feishuEvent(eventId, "dup check"));
		await first.json();
		const before = await debugState();
		const dup = await postWebhook(feishuEvent(eventId, "dup check"));
		const body = (await dup.json()) as Record<string, unknown>;
		assert(body.deduplicated === true, `expected dedup, got ${JSON.stringify(body)}`);
		const after = await debugState();
		assert(after.queueLength === before.queueLength, "duplicate event changed the queue");
	});
}

await check("agent task runs end to end (container + model)", async () => {
	if (messageTaskDone) {
		const state = await messageTaskDone;
		const result = state.lastTaskResult as Record<string, unknown>;
		assert(result.ok, `task failed: ${result.error}`);
		return `wake=${JSON.stringify(state.lastWake)}`;
	}
	const state = await runPrompt("请用一句话确认你在线，不要调用任何工具。");
	const result = state.lastTaskResult as Record<string, unknown>;
	assert(result.ok, `task failed: ${result.error}`);
	return `wake=${JSON.stringify(state.lastWake)}`;
});

await check("memory: remember -> sleep -> warm recall", async () => {
	await runPrompt("Use the memory tool (action=add) to save this fact: the user test codename is Zephyr-42. Then reply only DONE.");
	const sleepRes = await admin("/admin/debug/sleep", {
		method: "POST",
		body: JSON.stringify({ platform: PLATFORM, appId: APP_ID, openId: OPEN_ID }),
	});
	assert(sleepRes.ok, `sleep ${sleepRes.status}`);
	const slept = await debugState();
	assert(slept.running === false, "container still running after sleep");
	assert(slept.snapshotPresent === true, "no snapshot recorded after sleep");
	const state = await runPrompt("What is my test codename? Answer with just the codename.");
	const wake = state.lastWake as Record<string, unknown> | null;
	const result = state.lastTaskResult as Record<string, unknown>;
	assert(result.ok, `task failed: ${result.error}`);
	assert(String(result.output).includes("Zephyr-42"), `memory lost: ${result.output}`);
	return `wakeMode=${wake?.mode} latency=${wake?.latencyMs}ms`;
});

await check("memory: force-cold-restore -> R2 fallback recall", async () => {
	const res = await admin("/admin/debug/force-cold-restore", {
		method: "POST",
		body: JSON.stringify({ platform: PLATFORM, appId: APP_ID, openId: OPEN_ID }),
	});
	assert(res.ok, `force-cold-restore ${res.status}`);
	const state = await runPrompt("What is my test codename? Answer with just the codename.");
	const wake = state.lastWake as Record<string, unknown> | null;
	const result = state.lastTaskResult as Record<string, unknown>;
	assert(result.ok, `task failed: ${result.error}`);
	assert(wake?.mode === "r2_cold_fallback", `expected r2_cold_fallback got ${JSON.stringify(wake)}`);
	assert(String(result.output).includes("Zephyr-42"), `memory lost after cold restore: ${result.output}`);
	return `wakeMode=${wake?.mode} latency=${wake?.latencyMs}ms`;
});

let sharePath = "";
await check("artifact publish -> /r/:token works, tampered -> 404", async () => {
	const state = await runPrompt(
		"用 python 创建 /tmp/e2e-report.html，内容为 <h1>e2e</h1>，然后运行 " +
			"python /root/.hermes/skills/ecom-analytics/scripts/publish.py /tmp/e2e-report.html，把输出的 URL 原样回复给我。",
	);
	const result = state.lastTaskResult as Record<string, unknown>;
	assert(result.ok, `task failed: ${result.error}`);
	// The system records share URLs itself (the model may garble a ~200-char
	// signed token when echoing it, and is now told not to echo it at all).
	const urls = result.shareUrls as string[] | undefined;
	assert(urls && urls.length > 0, `no share URLs recorded: ${result.output}`);
	sharePath = new URL(urls[0]).pathname;
	const good = await fetch(`${BASE}${sharePath}`);
	assert(good.ok, `share link status ${good.status}`);
	const badToken = sharePath.slice(0, -2) + "zz";
	const bad = await fetch(`${BASE}${badToken}`);
	assert(bad.status === 404, `tampered share status ${bad.status}`);
});

await check("DELETE /admin/shares/:token revokes", async () => {
	const token = sharePath.split("/r/")[1];
	const res = await admin(`/admin/shares/${token}`, { method: "DELETE" });
	assert(res.ok, `delete ${res.status}`);
	const after = await fetch(`${BASE}${sharePath}`);
	assert(after.status === 404, `revoked share status ${after.status}`);
});

await check("scheduled task fires via alarm after sleep", async () => {
	await admin("/admin/debug/sleep", {
		method: "POST",
		body: JSON.stringify({ platform: PLATFORM, appId: APP_ID, openId: OPEN_ID }),
	});
	const res = await admin("/admin/schedules", {
		method: "POST",
		body: JSON.stringify({
			platform: PLATFORM,
			appId: APP_ID,
			openId: OPEN_ID,
			chatId: CHAT_ID,
			prompt: "定时巡检测试：请用一句话说明当前时间。不要调用任何工具。",
			at: Date.now() + 120_000,
		}),
	});
	assert(res.ok, `schedule ${res.status}`);
	const { at } = (await res.json()) as { at: number };
	const deadline = at + 8 * 60 * 1000;
	for (;;) {
		const state = await debugState();
		const result = state.lastTaskResult as Record<string, unknown> | null;
		if (result && Number(result.finishedAt) >= at) {
			assert(result.ok, `scheduled task failed: ${result.error}`);
			return `fired at finishedAt=${result.finishedAt} (scheduled=${at})`;
		}
		if (Date.now() > deadline) throw new Error(`schedule did not fire; state=${JSON.stringify(state)}`);
		await sleep(10_000);
	}
});

await check("mock-ecom API auth + data", async () => {
	const noAuth = await fetch(`${BASE}/mock-ecom/api/v1/products/top`);
	assert(noAuth.status === 401, `no auth status ${noAuth.status}`);
	const res = await fetch(`${BASE}/mock-ecom/api/v1/products/top?platform=tiktok&country=US&category=home_living`, {
		headers: { Authorization: "Bearer ek_e2elocalmockkey0001", "X-Plan-Tier": "enterprise" },
	});
	assert(res.ok, `status ${res.status}`);
	const body = (await res.json()) as { count?: number; products?: unknown[] };
	assert((body.count ?? 0) > 0, "empty product list");
});

console.log("\n=== RESULTS ===");
console.log(`${"check".padEnd(52)} ${"result".padEnd(8)} ${"ms".padStart(7)}  detail`);
for (const row of rows) {
	const status = row.ok === null ? "SKIP" : row.ok ? "PASS" : "FAIL";
	console.log(`${row.name.padEnd(52)} ${status.padEnd(8)} ${String(row.ms ?? "-").padStart(7)}  ${row.detail.slice(0, 200)}`);
}
const failed = rows.filter((r) => r.ok === false);
console.log(`\n${rows.filter((r) => r.ok === true).length} passed, ${rows.filter((r) => r.ok === null).length} skipped, ${failed.length} failed`);
process.exit(failed.length > 0 ? 1 : 0);
