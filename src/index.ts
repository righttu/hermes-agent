// Worker router: health, IM webhooks, Access-protected admin API, signed
// invite links, signed R2 share links and the mock e-commerce API.

import { verifyToken, signToken } from "./crypto";
import { handleMockEcom } from "./mock-ecom";
import { registerTenant, type TenantInput } from "./tenant";
import { tenantFormPage, resultPage, webhookHintPage, escapeHtml, adminHomePage } from "./pages";

export { TenantDO } from "./tenant";
export { UserAgentDO } from "./agent";
export { LlmGateway, EcomGateway, FilesGateway, TasksGateway } from "./gateways";

const INVITE_TTL_MS = 5 * 60 * 1000;

function html(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function tenantStub(env: Env, platform: string, appId: string) {
	return env.TENANT.get(env.TENANT.idFromName(`${platform}:${appId}`));
}

function agentStub(env: Env, platform: string, appId: string, openId: string) {
	return env.USER_AGENT.get(env.USER_AGENT.idFromName(`${platform}:${appId}:${openId}`));
}

async function deletePrefix(env: Env, prefix: string): Promise<number> {
	let deleted = 0;
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ prefix, cursor });
		if (page.objects.length > 0) {
			await env.BUCKET.delete(page.objects.map((o) => o.key));
			deleted += page.objects.length;
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return deleted;
}

// Fully removes a tenant: its users' UserAgentDOs (containers, storage,
// schedules), its TenantDO storage, and all its R2 objects.
async function deleteTenant(env: Env, platform: string, appId: string) {
	const tenant = tenantStub(env, platform, appId);
	const users = await tenant.listUsers();
	for (const user of users) {
		await agentStub(env, platform, appId, user.openId).wipe();
	}
	await tenant.wipe();
	let objects = 0;
	for (const prefix of [`state/${platform}/${appId}/`, `artifacts/${platform}/${appId}/`]) {
		objects += await deletePrefix(env, prefix);
	}
	await env.BUCKET.delete(`tenants/${platform}/${appId}`);
	return { deleted: `${platform}:${appId}`, users: users.length, objects };
}

async function parseBody(request: Request): Promise<Record<string, string>> {
	const contentType = request.headers.get("Content-Type") ?? "";
	if (contentType.includes("application/json")) {
		return (await request.json()) as Record<string, string>;
	}
	const form = await request.formData();
	const out: Record<string, string> = {};
	for (const [key, value] of form) out[key] = String(value);
	return out;
}

function toTenantInput(body: Record<string, string>): TenantInput {
	return {
		platform: body.platform as TenantInput["platform"],
		app_id: body.app_id ?? "",
		app_secret: body.app_secret ?? "",
		verification_token: body.verification_token ?? "",
		encrypt_key: body.encrypt_key || undefined,
		ecom_api_key: body.ecom_api_key ?? "",
		plan_tier: (body.plan_tier || "starter") as TenantInput["plan_tier"],
	};
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
	const wantsJson = (request.headers.get("Content-Type") ?? "").includes("application/json");
	const input = toTenantInput(await parseBody(request));
	const result = await registerTenant(env, input);
	if (!result.ok) {
		return wantsJson
			? Response.json(result, { status: 400 })
			: html(resultPage("Registration failed", `<p>${escapeHtml(result.error ?? "unknown error")}</p>`), 400);
	}
	return wantsJson ? Response.json(result) : html(webhookHintPage(result.webhookUrl!));
}

async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
	const path = url.pathname;

	if (path === "/admin" && request.method === "GET") {
		const listed = await env.BUCKET.list({ prefix: "tenants/", include: ["customMetadata"] });
		return html(adminHomePage(listed.objects.map((o) => o.customMetadata ?? {})));
	}
	if (path === "/admin/tenants" && request.method === "GET") {
		const listed = await env.BUCKET.list({ prefix: "tenants/", include: ["customMetadata"] });
		const tenants = listed.objects.map((o) => ({
			key: o.key,
			...(o.customMetadata ?? {}),
		}));
		return Response.json({ tenants });
	}
	if (path === "/admin/tenants/new" && request.method === "GET") {
		return html(tenantFormPage("Register tenant", "/admin/tenants"));
	}
	if (path === "/admin/tenants" && request.method === "POST") {
		return handleRegister(request, env);
	}
	const tenantMatch = path.match(/^\/admin\/tenants\/(feishu|lark)\/([^/]+)$/);
	if (tenantMatch && request.method === "DELETE") {
		const [, platform, appId] = tenantMatch;
		return Response.json(await deleteTenant(env, platform, appId));
	}
	// HTML forms cannot send DELETE, so the admin page posts here instead.
	const tenantDeleteMatch = path.match(/^\/admin\/tenants\/(feishu|lark)\/([^/]+)\/delete$/);
	if (tenantDeleteMatch && request.method === "POST") {
		const [, platform, appId] = tenantDeleteMatch;
		const result = await deleteTenant(env, platform, appId);
		if ((request.headers.get("Content-Type") ?? "").includes("application/json")) {
			return Response.json(result);
		}
		return new Response(null, { status: 303, headers: { Location: "/admin" } });
	}
	const usersMatch = path.match(/^\/admin\/tenants\/(feishu|lark)\/([^/]+)\/users$/);
	if (usersMatch && request.method === "GET") {
		const [, platform, appId] = usersMatch;
		return Response.json({ users: await tenantStub(env, platform, appId).listUsers() });
	}
	if (path === "/admin/invites" && request.method === "POST") {
		const token = await signToken(env, { t: "inv", exp: Date.now() + INVITE_TTL_MS });
		const inviteUrl = `${env.PUBLIC_BASE_URL}/invite/${token}`;
		if ((request.headers.get("Content-Type") ?? "").includes("application/json")) {
			return Response.json({ url: inviteUrl, expiresInMs: INVITE_TTL_MS });
		}
		return html(resultPage("Invite link (valid 5 minutes)", `<p><code>${escapeHtml(inviteUrl)}</code></p><p><a href="/admin">Back</a></p>`));
	}
	if (path === "/admin/schedules" && request.method === "POST") {
		const body = await parseBody(request);
		const result = await agentStub(env, body.platform ?? "", body.appId ?? "", body.openId ?? "").addSchedule({
			chatId: body.chatId ?? "",
			prompt: body.prompt ?? "",
			at: body.at ? Number(body.at) : undefined,
			everyMinutes: body.everyMinutes ? Number(body.everyMinutes) : undefined,
		});
		return Response.json(result);
	}
	if (path === "/admin/debug/sleep" && request.method === "POST") {
		const body = await parseBody(request);
		await agentStub(env, body.platform ?? "", body.appId ?? "", body.openId ?? "").sleepNow();
		return Response.json({ slept: true });
	}
	if (path === "/admin/debug/force-cold-restore" && request.method === "POST") {
		const body = await parseBody(request);
		await agentStub(env, body.platform ?? "", body.appId ?? "", body.openId ?? "").forceColdRestore();
		return Response.json({ forceCold: true });
	}
	if (path === "/admin/debug/state" && request.method === "GET") {
		const platform = url.searchParams.get("platform") ?? "";
		const appId = url.searchParams.get("appId") ?? "";
		const openId = url.searchParams.get("openId") ?? "";
		return Response.json(await agentStub(env, platform, appId, openId).debugState());
	}
	const shareMatch = path.match(/^\/admin\/shares\/(.+)$/);
	if (shareMatch && request.method === "DELETE") {
		const payload = await verifyToken(env, shareMatch[1], "shr");
		if (!payload || typeof payload.k !== "string") return new Response("Not Found", { status: 404 });
		await env.BUCKET.delete(payload.k);
		return Response.json({ deleted: true });
	}
	return new Response("Not Found", { status: 404 });
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path === "/health") {
			return Response.json({ ok: true });
		}

		const webhookMatch = path.match(/^\/webhook\/(feishu|lark)\/([^/]+)$/);
		if (webhookMatch && request.method === "POST") {
			const [, platform, appId] = webhookMatch;
			const headers: Record<string, string> = {};
			for (const name of ["x-lark-signature", "x-lark-request-timestamp", "x-lark-request-nonce"]) {
				const value = request.headers.get(name);
				if (value) headers[name] = value;
			}
			const result = await tenantStub(env, platform, appId).handleWebhook(await request.text(), headers);
			return Response.json(result.body, { status: result.status });
		}

		if (path === "/admin" || path.startsWith("/admin/")) {
			// Cloudflare Access authenticates /admin* at the edge; also verify
			// the audience in-band so a mis-scoped app cannot slip through.
			if (!ctx.access || ctx.access.aud !== env.ACCESS_AUD) {
				return new Response("Forbidden", { status: 403 });
			}
			return handleAdmin(request, env, url);
		}

		const inviteMatch = path.match(/^\/invite\/(.+)$/);
		if (inviteMatch) {
			const payload = await verifyToken(env, inviteMatch[1], "inv");
			if (!payload) return new Response("Not Found", { status: 404 });
			if (request.method === "GET") {
				return html(tenantFormPage("Accept invite — register tenant", `/invite/${inviteMatch[1]}`));
			}
			if (request.method === "POST") {
				return handleRegister(request, env);
			}
		}

		const shareMatch = path.match(/^\/r\/(.+)$/);
		if (shareMatch && request.method === "GET") {
			const payload = await verifyToken(env, shareMatch[1], "shr");
			if (!payload || typeof payload.k !== "string") return new Response("Not Found", { status: 404 });
			const object = await env.BUCKET.get(payload.k);
			if (!object) return new Response("Not Found", { status: 404 });
			const headers = new Headers();
			object.writeHttpMetadata(headers);
			return new Response(object.body, { headers });
		}

		if (path.startsWith("/mock-ecom/")) {
			return handleMockEcom(request, path.slice("/mock-ecom".length));
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
