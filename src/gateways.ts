// WorkerEntrypoints used as container egress intercepts. The container holds
// zero credentials: it calls http://llm.internal / http://ecom.internal /
// http://files.internal, which these entrypoints resolve using bindings and
// per-container props {platform, appId, openId}.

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
