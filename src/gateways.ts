// WorkerEntrypoints used as container egress intercepts. The container holds
// zero credentials: it calls http://llm.internal / http://ecom.internal /
// http://files.internal / http://tasks.internal, which these entrypoints
// resolve using bindings and per-container props {platform, appId, openId}.

import { WorkerEntrypoint } from "cloudflare:workers";

interface Props {
	platform: string;
	appId: string;
	openId: string;
}

export class LlmGateway extends WorkerEntrypoint<Env, Props> {
	async fetch(request: Request): Promise<Response> {
		try {
			const url = new URL(request.url);
			if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
				return Response.json({ error: "not found" }, { status: 404 });
			}
			const body = (await request.json()) as Record<string, unknown>;
			body.model = this.env.HERMES_MODEL;
			const { platform, appId, openId } = this.ctx.props;
			const result = await this.env.AI.run(this.env.HERMES_MODEL, body, {
				gateway: {
					id: this.env.AI_GATEWAY_ID,
					metadata: { platform, appId, openId },
				},
			});
			if (body.stream && result instanceof ReadableStream) {
				return new Response(result, {
					headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
				});
			}
			return Response.json(result);
		} catch (error) {
			// An uncaught throw surfaces inside the container as a bare
			// "Connection error" — always return a JSON error instead.
			return Response.json(
				{ error: { message: error instanceof Error ? error.message : String(error), type: "gateway_error" } },
				{ status: 502 },
			);
		}
	}
}

export class EcomGateway extends WorkerEntrypoint<Env, Props> {
	async fetch(request: Request): Promise<Response> {
		const { platform, appId, openId } = this.ctx.props;
		const tenantId = this.env.TENANT.idFromName(`${platform}:${appId}`);
		const agentId = this.env.USER_AGENT.idFromName(`${platform}:${appId}:${openId}`);
		this.ctx.waitUntil(this.env.USER_AGENT.get(agentId).progress("正在拉取电商数据…"));
		const url = new URL(request.url);
		return this.env.TENANT.get(tenantId).fetchEcom(`${url.pathname}${url.search}`);
	}
}

export class FilesGateway extends WorkerEntrypoint<Env, Props> {
	async fetch(request: Request): Promise<Response> {
		const { platform, appId, openId } = this.ctx.props;
		const agentId = this.env.USER_AGENT.idFromName(`${platform}:${appId}:${openId}`);
		const agent = this.env.USER_AGENT.get(agentId);
		const url = new URL(request.url);
		const filename = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
		if (request.method !== "PUT" || !filename) {
			return Response.json({ error: "PUT /<filename> required" }, { status: 400 });
		}
		const bytes = await request.arrayBuffer();
		const reportUrl = await agent.saveArtifact(
			filename,
			request.headers.get("Content-Type") ?? "application/octet-stream",
			bytes,
		);
		this.ctx.waitUntil(agent.progress("报告已生成"));
		return Response.json({ url: reportUrl });
	}
}

export class TasksGateway extends WorkerEntrypoint<Env, Props> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method !== "POST" || url.pathname !== "/schedules") {
			return Response.json({ error: "not found" }, { status: 404 });
		}
		const bad = (error: string) => Response.json({ error }, { status: 400 });

		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return bad("body must be JSON");
		}
		const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
		if (!prompt) return bad("prompt is required");

		const hasDelay = body.delay_minutes !== undefined;
		const hasAt = body.at !== undefined;
		if (hasDelay === hasAt) return bad("exactly one of delay_minutes or at is required");
		let atMs: number;
		if (hasDelay) {
			if (typeof body.delay_minutes !== "number" || !(body.delay_minutes > 0)) {
				return bad("delay_minutes must be a number > 0");
			}
			atMs = Date.now() + body.delay_minutes * 60_000;
		} else {
			if (typeof body.at !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/.test(body.at.trim())) {
				return bad("at must be an ISO 8601 string with an explicit offset, e.g. 2026-12-21T09:00:00+08:00");
			}
			atMs = Date.parse(body.at);
		}
		if (!Number.isFinite(atMs)) return bad("could not parse the schedule time");
		if (atMs < Date.now() - 60_000) return bad("schedule time is in the past");

		let everyMinutes: number | undefined;
		if (body.every_minutes !== undefined) {
			if (typeof body.every_minutes !== "number" || !Number.isInteger(body.every_minutes) || body.every_minutes < 1) {
				return bad("every_minutes must be an integer >= 1");
			}
			everyMinutes = body.every_minutes;
		}

		const { platform, appId, openId } = this.ctx.props;
		const agent = this.env.USER_AGENT.get(this.env.USER_AGENT.idFromName(`${platform}:${appId}:${openId}`));
		let result: { id: string; at: number };
		try {
			result = await agent.addSchedule({ prompt, at: atMs, everyMinutes });
		} catch (error) {
			return bad(error instanceof Error ? error.message : String(error));
		}
		this.ctx.waitUntil(agent.progress("已设置定时任务"));
		return Response.json({ id: result.id, at: new Date(result.at).toISOString() });
	}
}
