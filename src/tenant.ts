// TenantDO: one Durable Object per tenant, named `${platform}:${appId}`.
// Holds the tenant's encrypted IM + e-commerce credentials in its own SQLite
// storage, verifies/decrypts webhooks, caches tenant_access_token and owns
// all outbound calls to Feishu/Lark so secrets never leave this object.

import { DurableObject } from "cloudflare:workers";
import { decryptSecret, encryptSecret } from "./crypto";
import { handleMockEcom } from "./mock-ecom";

export type Platform = "feishu" | "lark";

const API_BASE: Record<Platform, string> = {
	feishu: "https://open.feishu.cn/open-apis",
	lark: "https://open.larksuite.com/open-apis",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface TenantInput {
	platform: Platform;
	app_id: string;
	app_secret: string;
	verification_token: string;
	encrypt_key?: string;
	ecom_api_key: string;
	plan_tier: "starter" | "pro" | "enterprise";
}

interface TenantConfig {
	platform: Platform;
	appId: string;
	appSecret: string;
	verificationToken: string;
	encryptKey: string | null;
	ecomApiKey: string;
	planTier: string;
}

interface StoredConfig {
	platform: string;
	app_id: string;
	app_secret_enc: string;
	verification_token_enc: string;
	encrypt_key_enc: string | null;
	ecom_api_key_enc: string;
	plan_tier: string;
	created_at: number;
}

export function apiBaseFor(platform: string): string {
	return API_BASE[platform as Platform] ?? API_BASE.feishu;
}

// ---------------------------------------------------------------------------
// Feishu event encryption helpers (Encrypt Key scheme)
// ---------------------------------------------------------------------------

async function sha256Hex(data: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(data));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Key(data: string): Promise<CryptoKey> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(data));
	return crypto.subtle.importKey("raw", digest, "AES-CBC", false, ["decrypt"]);
}

// encrypt_key mode: body.encrypt is base64(iv || AES-256-CBC(payload)) where
// the key is SHA-256(encrypt_key). Signature: sha256(timestamp+nonce+key+body).
async function decryptEventBody(encryptKey: string, encryptB64: string): Promise<string | null> {
	try {
		const packed = Uint8Array.from(atob(encryptB64), (c) => c.charCodeAt(0));
		const iv = packed.subarray(0, 16);
		const ciphertext = packed.subarray(16);
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-CBC", iv },
			await sha256Key(encryptKey),
			ciphertext,
		);
		return decoder.decode(plain);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Card templates (kept deliberately small)
// ---------------------------------------------------------------------------

// Card JSON 1.0 shape. update_multi must be declared on send AND on every
// PATCH for the update API to apply (per Feishu patch-card docs).
function card(title: string, lines: string[]): unknown {
	return {
		config: { update_multi: true },
		header: { title: { tag: "plain_text", content: title }, template: "blue" },
		elements: lines.map((line) => ({ tag: "markdown", content: line })),
	};
}

export const cards = {
	thinking: () => card("EcomPilot 分析中", ["正在调用电商数据生成分析…"]),
	progress: (stage: string) => card("EcomPilot 分析中", [stage]),
	final: (summary: string, links: string[]) =>
		card("EcomPilot 分析报告", [summary, ...links.map((url) => `[查看完整报告](${url})`)]),
	error: (detail: string) => card("EcomPilot 分析失败", [`任务执行出错：${detail}`]),
	briefing: (prompt: string) => card("EcomPilot 定时巡检", [`定时任务已触发：${prompt}`]),
};

// ---------------------------------------------------------------------------
// registerTenant — shared by /admin/tenants and /invite/:token
// ---------------------------------------------------------------------------

export interface RegisterResult {
	ok: boolean;
	error?: string;
	webhookUrl?: string;
}

export async function registerTenant(env: Env, input: TenantInput): Promise<RegisterResult> {
	const platform = input.platform;
	if (platform !== "feishu" && platform !== "lark") {
		return { ok: false, error: `unsupported platform: ${platform}` };
	}
	for (const field of ["app_id", "app_secret", "verification_token", "ecom_api_key"] as const) {
		if (!input[field]) return { ok: false, error: `missing field: ${field}` };
	}
	// Live-validate the app credentials against the platform before storing.
	let tokenRes: Response;
	try {
		tokenRes = await fetch(`${apiBaseFor(platform)}/auth/v3/tenant_access_token/internal`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ app_id: input.app_id, app_secret: input.app_secret }),
		});
	} catch (error) {
		return { ok: false, error: `${platform} token endpoint unreachable: ${String(error)}` };
	}
	let tokenJson: { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
	try {
		tokenJson = (await tokenRes.json()) as typeof tokenJson;
	} catch {
		return { ok: false, error: `${platform} token endpoint returned non-JSON (status ${tokenRes.status})` };
	}
	if (tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
		return { ok: false, error: `${platform} rejected credentials: ${tokenJson.msg ?? `code ${tokenJson.code}`}` };
	}
	const now = Date.now();
	const id = env.TENANT.idFromName(`${platform}:${input.app_id}`);
	await env.TENANT.get(id).save({
		platform,
		app_id: input.app_id,
		app_secret_enc: await encryptSecret(env, input.app_secret),
		verification_token_enc: await encryptSecret(env, input.verification_token),
		encrypt_key_enc: input.encrypt_key ? await encryptSecret(env, input.encrypt_key) : null,
		ecom_api_key_enc: await encryptSecret(env, input.ecom_api_key),
		plan_tier: input.plan_tier,
		created_at: now,
	});
	await env.BUCKET.put(`tenants/${platform}/${input.app_id}`, "", {
		customMetadata: {
			platform,
			appId: input.app_id,
			planTier: input.plan_tier,
			createdAt: String(now),
		},
	});
	return { ok: true, webhookUrl: `${env.PUBLIC_BASE_URL}/webhook/${platform}/${input.app_id}` };
}

// ---------------------------------------------------------------------------
// TenantDO
// ---------------------------------------------------------------------------

interface UserAgentTask {
	chatId: string;
	cardMessageId: string | null;
	text: string;
}

// Concrete shape so the RPC return type stays serializable.
export interface WebhookReply {
	status: number;
	body: {
		challenge?: string;
		error?: string;
		enqueued?: boolean;
		ignored?: boolean;
		deduplicated?: boolean;
	};
}

export class TenantDO extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS config (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				platform TEXT NOT NULL,
				app_id TEXT NOT NULL,
				app_secret_enc TEXT NOT NULL,
				verification_token_enc TEXT NOT NULL,
				encrypt_key_enc TEXT,
				ecom_api_key_enc TEXT NOT NULL,
				plan_tier TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS events (
				event_id TEXT PRIMARY KEY,
				ts INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS users (
				open_id TEXT PRIMARY KEY,
				chat_id TEXT NOT NULL,
				last_seen INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS token_cache (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				token TEXT NOT NULL,
				expires_at INTEGER NOT NULL
			);
		`);
	}

	async save(cfg: StoredConfig): Promise<void> {
		this.ctx.storage.sql.exec(
			`INSERT OR REPLACE INTO config
			 (id, platform, app_id, app_secret_enc, verification_token_enc, encrypt_key_enc, ecom_api_key_enc, plan_tier, created_at)
			 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
			cfg.platform, cfg.app_id, cfg.app_secret_enc, cfg.verification_token_enc,
			cfg.encrypt_key_enc, cfg.ecom_api_key_enc, cfg.plan_tier, cfg.created_at,
		);
		this.ctx.storage.sql.exec("DELETE FROM token_cache");
	}

	private async loadConfig(): Promise<TenantConfig | null> {
		const rows = this.ctx.storage.sql.exec("SELECT * FROM config WHERE id = 1").toArray();
		const row = rows[0] as Record<string, SqlStorageValue> | undefined;
		if (!row) return null;
		return {
			platform: row.platform as Platform,
			appId: String(row.app_id),
			appSecret: await decryptSecret(this.env, String(row.app_secret_enc)),
			verificationToken: await decryptSecret(this.env, String(row.verification_token_enc)),
			encryptKey: row.encrypt_key_enc ? await decryptSecret(this.env, String(row.encrypt_key_enc)) : null,
			ecomApiKey: await decryptSecret(this.env, String(row.ecom_api_key_enc)),
			planTier: String(row.plan_tier),
		};
	}

	private async tenantToken(cfg: TenantConfig): Promise<string | null> {
		const now = Date.now();
		const cached = this.ctx.storage.sql.exec("SELECT token, expires_at FROM token_cache WHERE id = 1").toArray()[0];
		if (cached && Number(cached.expires_at) - 5 * 60 * 1000 > now) {
			return String(cached.token);
		}
		const res = await fetch(`${apiBaseFor(cfg.platform)}/auth/v3/tenant_access_token/internal`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
		});
		const json = (await res.json()) as { code?: number; tenant_access_token?: string; expire?: number };
		if (json.code !== 0 || !json.tenant_access_token) return null;
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO token_cache (id, token, expires_at) VALUES (1, ?, ?)",
			json.tenant_access_token,
			now + (json.expire ?? 7200) * 1000,
		);
		return json.tenant_access_token;
	}

	private async imRequest(cfg: TenantConfig, method: string, path: string, body: unknown): Promise<Record<string, unknown> | null> {
		const token = await this.tenantToken(cfg);
		if (!token) return null;
		try {
			const res = await fetch(`${apiBaseFor(cfg.platform)}${path}`, {
				method,
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
			});
			const json = (await res.json()) as Record<string, unknown>;
			if (typeof json.code === "number" && json.code !== 0) {
				console.error(JSON.stringify({ event: "im_api_error", path, code: json.code, msg: json.msg }));
			}
			return json;
		} catch (error) {
			console.error(JSON.stringify({ event: "im_request_failed", path, error: String(error) }));
			return null;
		}
	}

	async sendCard(chatId: string, cardPayload: unknown): Promise<string | null> {
		const cfg = await this.loadConfig();
		if (!cfg) return null;
		const json = await this.imRequest(cfg, "POST", "/im/v1/messages?receive_id_type=chat_id", {
			receive_id: chatId,
			msg_type: "interactive",
			content: JSON.stringify(cardPayload),
		});
		const data = json?.data as Record<string, unknown> | undefined;
		return (data?.message_id as string) ?? null;
	}

	async patchCard(messageId: string, cardPayload: unknown): Promise<void> {
		const cfg = await this.loadConfig();
		if (!cfg) return;
		await this.imRequest(cfg, "PATCH", `/im/v1/messages/${messageId}`, {
			content: JSON.stringify(cardPayload),
		});
	}

	// Called by EcomGateway: attaches this tenant's credentials and forwards
	// to ECOM_API_BASE_URL, or to the in-process mock when it is empty.
	async fetchEcom(pathAndQuery: string): Promise<Response> {
		const cfg = await this.loadConfig();
		if (!cfg) return Response.json({ error: "tenant not registered" }, { status: 404 });
		if (!this.env.ECOM_API_BASE_URL) {
			return handleMockEcom(
				new Request(`https://mock.local${pathAndQuery}`, {
					headers: {
						Authorization: `Bearer ${cfg.ecomApiKey}`,
						"X-Plan-Tier": cfg.planTier,
					},
				}),
				pathAndQuery.split("?")[0],
			);
		}
		return fetch(`${this.env.ECOM_API_BASE_URL}${pathAndQuery}`, {
			headers: {
				Authorization: `Bearer ${cfg.ecomApiKey}`,
				"X-Plan-Tier": cfg.planTier,
			},
		});
	}

	async listUsers(): Promise<{ openId: string; chatId: string; lastSeen: number }[]> {
		return this.ctx.storage.sql
			.exec("SELECT open_id, chat_id, last_seen FROM users ORDER BY last_seen DESC")
			.toArray()
			.map((r) => ({ openId: String(r.open_id), chatId: String(r.chat_id), lastSeen: Number(r.last_seen) }));
	}

	async wipe(): Promise<void> {
		this.ctx.storage.sql.exec("DELETE FROM config");
		this.ctx.storage.sql.exec("DELETE FROM events");
		this.ctx.storage.sql.exec("DELETE FROM users");
		this.ctx.storage.sql.exec("DELETE FROM token_cache");
	}

	private seenEvent(eventId: string): boolean {
		const day = 24 * 60 * 60 * 1000;
		this.ctx.storage.sql.exec("DELETE FROM events WHERE ts < ?", Date.now() - day);
		const cursor = this.ctx.storage.sql.exec("INSERT OR IGNORE INTO events (event_id, ts) VALUES (?, ?)", eventId, Date.now());
		return cursor.rowsWritten === 0;
	}

	// Returns the status code and body the Worker should send back.
	async handleWebhook(rawBody: string, headers: Record<string, string>): Promise<WebhookReply> {
		const cfg = await this.loadConfig();
		if (!cfg) return { status: 404, body: { error: "tenant not registered" } };

		let eventBody = rawBody;
		if (cfg.encryptKey) {
			// Encrypted mode: verify the signature when the header is present
			// (Feishu may omit it on some callbacks), then always decrypt and
			// let the token check below do the final authentication.
			const signature = headers["x-lark-signature"];
			if (signature !== undefined) {
				const timestamp = headers["x-lark-request-timestamp"] ?? "";
				const nonce = headers["x-lark-request-nonce"] ?? "";
				const expected = await sha256Hex(timestamp + nonce + cfg.encryptKey + rawBody);
				if (signature !== expected) {
					return { status: 401, body: { error: "bad signature" } };
				}
			}
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(rawBody) as Record<string, unknown>;
			} catch {
				return { status: 400, body: { error: "invalid json" } };
			}
			const decrypted = typeof parsed.encrypt === "string" ? await decryptEventBody(cfg.encryptKey, parsed.encrypt) : null;
			if (!decrypted) return { status: 400, body: { error: "decrypt failed" } };
			eventBody = decrypted;
		}

		let payload: Record<string, unknown>;
		try {
			payload = JSON.parse(eventBody) as Record<string, unknown>;
		} catch {
			return { status: 400, body: { error: "invalid json" } };
		}

		// Token check: v1 url_verification uses top-level `token`; v2 events
		// carry it under header.token.
		const header = (payload.header ?? {}) as Record<string, unknown>;
		const presented = (payload.token ?? header.token) as string | undefined;
		if (presented !== cfg.verificationToken) {
			return { status: 401, body: { error: "bad token" } };
		}

		if (payload.type === "url_verification") {
			return { status: 200, body: { challenge: String(payload.challenge ?? "") } };
		}

		const eventType = header.event_type as string | undefined;
		const eventId = header.event_id as string | undefined;
		if (eventType !== "im.message.receive_v1" || !eventId) {
			return { status: 200, body: { ignored: true } };
		}
		if (this.seenEvent(eventId)) {
			return { status: 200, body: { deduplicated: true } };
		}

		const event = (payload.event ?? {}) as Record<string, unknown>;
		const sender = (event.sender ?? {}) as Record<string, unknown>;
		if (sender.sender_type !== "user") {
			return { status: 200, body: { ignored: true } };
		}
		const senderId = (sender.sender_id ?? {}) as Record<string, unknown>;
		const openId = senderId.open_id as string | undefined;
		const message = (event.message ?? {}) as Record<string, unknown>;
		const chatId = message.chat_id as string | undefined;
		if (!openId || !chatId || message.message_type !== "text") {
			return { status: 200, body: { ignored: true } };
		}
		let text = "";
		try {
			const content = JSON.parse(String(message.content)) as Record<string, unknown>;
			// Strip @_user_N mention placeholders left in group text messages.
			text = String(content.text ?? "").replaceAll(/@_user_\d+/g, "").trim();
		} catch {
			return { status: 200, body: { ignored: true } };
		}
		if (!text) return { status: 200, body: { ignored: true } };

		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO users (open_id, chat_id, last_seen) VALUES (?, ?, ?)",
			openId, chatId, Date.now(),
		);

		// Non-fatal: card send failures (e.g. bad chat id) still allow the task.
		let cardMessageId: string | null = null;
		try {
			cardMessageId = await this.sendCard(chatId, cards.thinking());
		} catch (error) {
			console.error(JSON.stringify({ event: "thinking_card_failed", error: String(error) }));
		}

		const task: UserAgentTask = { chatId, cardMessageId, text };
		const agentId = this.env.USER_AGENT.idFromName(`${cfg.platform}:${cfg.appId}:${openId}`);
		await this.env.USER_AGENT.get(agentId).enqueue(task);
		return { status: 200, body: { enqueued: true } };
	}
}
