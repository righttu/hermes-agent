// UserAgentDO: one Durable Object per user (`${platform}:${appId}:${openId}`)
// owning one container. Manages wake (warm/snapshot/R2 cold fallback), task
// queue, schedules, idle sleep (R2 backup first, snapshot second), and the
// RPCs used by the container egress gateways.

import { DurableObject } from "cloudflare:workers";
import { signToken } from "./crypto";
import { cards } from "./tenant";

const HEALTH_TIMEOUT_SNAPSHOT_MS = 45_000;
const HEALTH_TIMEOUT_COLD_MS = 60_000;
const INACTIVITY_GRACE_MS = 5 * 60 * 1000;
const STOP_GRACE_MS = 10_000;
const SIGTERM = 15;
const SHARE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// The DO's own identity comes from ctx.id.name, so inputs carry no
// platform/appId/openId (those only address the stub from the outside).
export interface EnqueueInput {
	chatId: string;
	cardMessageId: string | null;
	text: string;
}

export interface ScheduleInput {
	chatId?: string;
	prompt: string;
	at?: number;
	everyMinutes?: number;
}

interface Task {
	id: string;
	prompt: string;
	chatId: string;
	cardMessageId: string | null;
	scheduled: boolean;
}

interface Schedule {
	id: string;
	chatId: string;
	prompt: string;
	at: number;
	everyMinutes?: number;
}

interface SnapshotRecord {
	handle: { id: string };
	imageRef: string;
	backedUpAt: number;
}

interface WakeRecord {
	mode: string;
	latencyMs: number;
}

interface TaskResultRecord {
	taskId: string;
	ok: boolean;
	output?: string;
	error: string | null;
	shareUrls: string[];
	finishedAt: number;
}

// Concrete shape so the RPC return type stays serializable.
interface DebugState {
	running: boolean;
	lastWake: WakeRecord | null;
	snapshotPresent: boolean;
	forceCold: boolean;
	lastActiveAt: number | null;
	queueLength: number;
	currentTask: string | null;
	schedules: Schedule[];
	lastTaskResult: TaskResultRecord | null;
}

interface RunResult {
	ok: boolean;
	output?: string;
	error?: string;
	durationMs?: number;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class UserAgentDO extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const container = ctx.container;
		if (container?.running) {
			// DO restarts lose the inactivity timeout; set it again per docs.
			void ctx.blockConcurrencyWhile(() =>
				container.setInactivityTimeout(this.idleMs() + INACTIVITY_GRACE_MS).catch((error: unknown) => {
					console.error(JSON.stringify({ event: "inactivity_timeout_failed", error: String(error) }));
				}),
			);
		}
	}

	private idleMs(): number {
		return Number(this.env.IDLE_TIMEOUT_MS) || 120_000;
	}

	private identity(): { platform: string; appId: string; openId: string } {
		const parts = (this.ctx.id.name ?? "").split(":");
		return { platform: parts[0] ?? "", appId: parts[1] ?? "", openId: parts.slice(2).join(":") };
	}

	private tenant() {
		const { platform, appId } = this.identity();
		return this.env.TENANT.get(this.env.TENANT.idFromName(`${platform}:${appId}`));
	}

	private stateKey(): string {
		const { platform, appId, openId } = this.identity();
		return `state/${platform}/${appId}/${openId}/hermes-state.tar.gz`;
	}

	// ------------------------------------------------------------------
	// RPC surface
	// ------------------------------------------------------------------

	async enqueue(input: EnqueueInput): Promise<void> {
		const queue = (await this.ctx.storage.get<Task[]>("queue")) ?? [];
		queue.push({ id: crypto.randomUUID(), prompt: input.text, chatId: input.chatId, cardMessageId: input.cardMessageId, scheduled: false });
		await this.ctx.storage.put({ queue, lastActiveAt: Date.now() });
		await this.ctx.storage.setAlarm(Date.now());
	}

	async addSchedule(input: ScheduleInput): Promise<{ id: string; at: number }> {
		// The tasks gateway omits chatId: deliver to the chat that asked.
		const chatId = input.chatId ?? (await this.ctx.storage.get<Task>("current"))?.chatId;
		if (!chatId) throw new Error("no chat to deliver to");
		const schedules = (await this.ctx.storage.get<Schedule[]>("schedules")) ?? [];
		const schedule: Schedule = {
			id: crypto.randomUUID(),
			chatId,
			prompt: input.prompt,
			at: input.at ?? Date.now() + (input.everyMinutes ?? 60) * 60_000,
			everyMinutes: input.everyMinutes,
		};
		schedules.push(schedule);
		await this.ctx.storage.put({ schedules, lastActiveAt: Date.now() });
		await this.scheduleNextAlarm();
		return { id: schedule.id, at: schedule.at };
	}

	async debugState(): Promise<DebugState> {
		const [lastWake, snapshot, lastActiveAt, queue, schedules, current, forceCold, lastTaskResult] = await Promise.all([
			this.ctx.storage.get<WakeRecord>("lastWake"),
			this.ctx.storage.get<SnapshotRecord>("snapshot"),
			this.ctx.storage.get<number>("lastActiveAt"),
			this.ctx.storage.get<Task[]>("queue"),
			this.ctx.storage.get<Schedule[]>("schedules"),
			this.ctx.storage.get<Task>("current"),
			this.ctx.storage.get<boolean>("forceCold"),
			this.ctx.storage.get<TaskResultRecord>("lastTaskResult"),
		]);
		return {
			running: this.ctx.container?.running ?? false,
			lastWake: lastWake ?? null,
			snapshotPresent: Boolean(snapshot),
			forceCold: forceCold ?? false,
			lastActiveAt: lastActiveAt ?? null,
			queueLength: queue?.length ?? 0,
			currentTask: current?.id ?? null,
			schedules: schedules ?? [],
			lastTaskResult: lastTaskResult ?? null,
		};
	}

	// Tenant deletion: drop everything this user ever had. Container snapshots
	// cannot be deleted via the API (they expire after ~30 days), so dropping
	// the record is all we can do.
	async wipe(): Promise<void> {
		if (this.ctx.container?.running) {
			await this.ctx.container.destroy("tenant wipe").catch(() => undefined);
		}
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	async forceColdRestore(): Promise<void> {
		await this.ctx.storage.delete("snapshot");
		await this.ctx.storage.put("forceCold", true);
		if (this.ctx.container?.running) {
			await this.ctx.container.destroy("forceColdRestore");
		}
	}

	async sleepNow(): Promise<void> {
		await this.sleep();
	}

	// progress(stage) is called by the container's egress gateways mid-task.
	async progress(stage: string): Promise<void> {
		const [current, lastStage] = await Promise.all([
			this.ctx.storage.get<Task>("current"),
			this.ctx.storage.get<string>("lastStage"),
		]);
		if (!current?.cardMessageId || stage === lastStage) return;
		await this.ctx.storage.put({ lastStage: stage, lastActiveAt: Date.now() });
		try {
			await this.tenant().patchCard(current.cardMessageId, cards.progress(stage));
		} catch (error) {
			console.error(JSON.stringify({ event: "progress_card_failed", error: String(error) }));
		}
	}

	// Called by FilesGateway: the filename is sanitised and the
	// artifacts/{platform}/{appId}/{openId}/{taskId}/ prefix is built here only,
	// so the container can never escape its own R2 namespace.
	async saveArtifact(filename: string, contentType: string, bytes: ArrayBuffer): Promise<string> {
		const { platform, appId, openId } = this.identity();
		const current = await this.ctx.storage.get<Task>("current");
		const safe = filename.replaceAll(/[^A-Za-z0-9._-]/g, "_").slice(-128) || "artifact";
		const key = `artifacts/${platform}/${appId}/${openId}/${current?.id ?? "misc"}/${safe}`;
		await this.env.BUCKET.put(key, bytes, { httpMetadata: { contentType } });
		const token = await signToken(this.env, { t: "shr", k: key, exp: Date.now() + SHARE_TTL_MS });
		const url = `${this.env.PUBLIC_BASE_URL}/r/${token}`;
		// The system owns share links: the card appends them so the model never
		// has to echo a ~200-char signed token back in prose.
		const taskId = current?.id ?? "misc";
		const shares = (await this.ctx.storage.get<{ taskId: string; urls: string[] }>("taskShares")) ?? {
			taskId,
			urls: [],
		};
		if (shares.taskId !== taskId) {
			shares.taskId = taskId;
			shares.urls = [];
		}
		shares.urls.push(url);
		await this.ctx.storage.put("taskShares", shares);
		return url;
	}

	// ------------------------------------------------------------------
	// Alarm: single dispatcher for queue, schedules and idle sleep.
	// Runs at most one task per firing; RPCs are still served while the
	// alarm awaits container I/O (compat >= 2026-10-01 keeps the DO alive).
	// ------------------------------------------------------------------

	async alarm(): Promise<void> {
		try {
			const now = Date.now();
			const schedules = (await this.ctx.storage.get<Schedule[]>("schedules")) ?? [];
			const due = schedules.filter((s) => s.at <= now);
			const briefingIds: (string | null)[] = [];
			for (const schedule of due) {
				let cardMessageId: string | null = null;
				try {
					cardMessageId = await this.tenant().sendCard(schedule.chatId, cards.briefing(schedule.prompt));
				} catch (error) {
					console.error(JSON.stringify({ event: "briefing_card_failed", error: String(error) }));
				}
				briefingIds.push(cardMessageId);
			}
			if (due.length > 0) {
				await this.ctx.storage.transaction(async () => {
					const current = (await this.ctx.storage.get<Schedule[]>("schedules")) ?? [];
					const queue = (await this.ctx.storage.get<Task[]>("queue")) ?? [];
					const remaining: Schedule[] = [];
					for (const schedule of current) {
						const index = due.findIndex((d) => d.id === schedule.id);
						if (index === -1) {
							remaining.push(schedule);
							continue;
						}
						queue.push({
							id: crypto.randomUUID(),
							prompt: schedule.prompt,
							chatId: schedule.chatId,
							cardMessageId: briefingIds[index],
							scheduled: true,
						});
						if (schedule.everyMinutes) {
							schedule.at = now + schedule.everyMinutes * 60_000;
							remaining.push(schedule);
						}
					}
					await this.ctx.storage.put({ schedules: remaining, queue });
				});
			}
			await this.runNextTask();
			const lastActiveAt = (await this.ctx.storage.get<number>("lastActiveAt")) ?? Date.now();
			if (this.ctx.container?.running && Date.now() - lastActiveAt >= this.idleMs()) {
				await this.sleep();
			}
		} catch (error) {
			// Never let the alarm throw into a retry loop.
			console.error(JSON.stringify({ event: "alarm_failed", error: String(error) }));
		}
		try {
			await this.scheduleNextAlarm();
		} catch (error) {
			console.error(JSON.stringify({ event: "alarm_schedule_failed", error: String(error) }));
		}
	}

	private async runNextTask(): Promise<void> {
		// Re-queue a task orphaned by a DO restart mid-run.
		const orphaned = await this.ctx.storage.get<Task>("current");
		const queue = (await this.ctx.storage.get<Task[]>("queue")) ?? [];
		if (orphaned) queue.unshift(orphaned);
		const task = queue.shift();
		if (!task) {
			if (orphaned) await this.ctx.storage.put({ queue });
			return;
		}
		await this.ctx.storage.put({ queue, current: task });
		await this.ctx.storage.delete("lastStage");
		try {
			await this.runTask(task);
		} catch (error) {
			console.error(JSON.stringify({ event: "task_failed", task: task.id, error: String(error) }));
			await this.ctx.storage.put("lastTaskResult", {
				taskId: task.id, ok: false, error: String(error), shareUrls: [], finishedAt: Date.now(),
			});
			if (task.cardMessageId) {
				try {
					await this.tenant().patchCard(task.cardMessageId, cards.error(String(error)));
				} catch (cardError) {
					console.error(JSON.stringify({ event: "error_card_failed", error: String(cardError) }));
				}
			}
		}
		await this.ctx.storage.delete("current");
		await this.ctx.storage.put("lastActiveAt", Date.now());
	}

	private async scheduleNextAlarm(): Promise<void> {
		const candidates: number[] = [];
		const schedules = (await this.ctx.storage.get<Schedule[]>("schedules")) ?? [];
		for (const schedule of schedules) candidates.push(schedule.at);
		const queue = (await this.ctx.storage.get<Task[]>("queue")) ?? [];
		if (queue.length > 0) candidates.push(Date.now());
		if (this.ctx.container?.running) {
			const lastActiveAt = (await this.ctx.storage.get<number>("lastActiveAt")) ?? Date.now();
			candidates.push(lastActiveAt + this.idleMs());
		}
		if (candidates.length > 0) {
			await this.ctx.storage.setAlarm(Math.min(...candidates));
		}
	}

	// ------------------------------------------------------------------
	// Container lifecycle
	// ------------------------------------------------------------------

	private port() {
		return this.ctx.container!.getTcpPort(8080);
	}

	private async healthOk(): Promise<boolean> {
		try {
			const res = await this.port().fetch("http://container/health");
			return res.ok;
		} catch {
			return false;
		}
	}

	private async waitHealthy(timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (await this.healthOk()) return true;
			await delay(1000);
		}
		return false;
	}

	private async wake(): Promise<string> {
		const startedAt = Date.now();
		const container = this.ctx.container;
		if (!container) throw new Error("no container bound to this Durable Object");

		let mode: string;
		if (container.running && (await this.healthOk())) {
			mode = "warm_running";
		} else {
			if (container.running) {
				await container.destroy("unhealthy").catch(() => undefined);
			}
			// Intercepts must be re-registered for every new container.
			const props = this.identity();
			await container.interceptOutboundHttp("llm.internal", this.ctx.exports.LlmGateway({ props }));
			await container.interceptOutboundHttp("ecom.internal", this.ctx.exports.EcomGateway({ props }));
			await container.interceptOutboundHttp("files.internal", this.ctx.exports.FilesGateway({ props }));
			await container.interceptOutboundHttp("tasks.internal", this.ctx.exports.TasksGateway({ props }));

			const env = {
				CUSTOM_BASE_URL: "http://llm.internal/v1",
				OPENAI_API_KEY: "unused",
				HERMES_MODEL: this.env.HERMES_MODEL,
			};
			const instance = { vcpu: 2, memoryMib: 4096, diskMb: 20_000 };
			const snapshot = await this.ctx.storage.get<SnapshotRecord>("snapshot");
			const forceCold = (await this.ctx.storage.get<boolean>("forceCold")) ?? false;

			let started = false;
			if (snapshot && snapshot.imageRef === container.images.base && !forceCold) {
				try {
					container.start({ containerSnapshot: snapshot.handle, enableInternet: false, instance, env });
					if (await this.waitHealthy(HEALTH_TIMEOUT_SNAPSHOT_MS)) {
						mode = "snapshot";
						started = true;
					}
				} catch (error) {
					console.error(JSON.stringify({ event: "snapshot_start_failed", error: String(error) }));
				}
				if (!started) {
					await container.destroy("snapshot start failed").catch(() => undefined);
				}
			}

			if (!started) {
				container.start({ image: container.images.base, enableInternet: false, instance, env });
				if (!(await this.waitHealthy(HEALTH_TIMEOUT_COLD_MS))) {
					throw new Error("container failed health check after cold start");
				}
				const backup = await this.env.BUCKET.get(this.stateKey());
				if (backup) {
					const res = await this.port().fetch("http://container/restore", { method: "POST", body: backup.body });
					mode = res.ok ? "r2_cold_fallback" : "cold_fresh";
					if (!res.ok) {
						console.error(JSON.stringify({ event: "r2_restore_failed", status: res.status }));
					}
				} else {
					mode = "cold_fresh";
				}
			}
			await container.setInactivityTimeout(this.idleMs() + INACTIVITY_GRACE_MS);
			if (forceCold) await this.ctx.storage.delete("forceCold");
			this.ctx.waitUntil(
				container.monitor().catch((error) => {
					console.error(JSON.stringify({ event: "container_exited", error: String(error) }));
				}),
			);
		}

		const record: WakeRecord = { mode: mode!, latencyMs: Date.now() - startedAt };
		await this.ctx.storage.put("lastWake", record);
		console.log(JSON.stringify({ event: "wake", ...this.identity(), ...record }));
		return record.mode;
	}

	private async runTask(task: Task): Promise<void> {
		await this.wake();
		const res = await this.port().fetch("http://container/run", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ prompt: task.prompt }),
		});
		const result = (await res.json()) as RunResult;
		const shares = await this.ctx.storage.get<{ taskId: string; urls: string[] }>("taskShares");
		const shareUrls = shares?.taskId === task.id ? shares.urls : [];
		console.log(JSON.stringify({ event: "task_done", task: task.id, ok: result.ok, durationMs: result.durationMs }));
		await this.ctx.storage.put("lastTaskResult", {
			taskId: task.id,
			ok: result.ok,
			output: (result.output ?? "").slice(0, 8000),
			error: result.error ?? null,
			shareUrls,
			finishedAt: Date.now(),
		});
		if (task.cardMessageId) {
			try {
				await this.tenant().patchCard(
					task.cardMessageId,
					result.ok ? cards.final(result.output ?? "", shareUrls) : cards.error(result.error ?? "unknown error"),
				);
			} catch (error) {
				console.error(JSON.stringify({ event: "final_card_failed", error: String(error) }));
			}
		}
		if (!result.ok) throw new Error(result.error ?? "container run failed");
	}

	// Order matters: durable R2 backup (authoritative) first, snapshot second.
	private async sleep(): Promise<void> {
		const container = this.ctx.container;
		if (!container?.running) return;
		try {
			const res = await this.port().fetch("http://container/backup", { method: "POST" });
			if (res.ok && res.body) {
				await this.env.BUCKET.put(this.stateKey(), res.body, {
					httpMetadata: { contentType: "application/gzip" },
				});
				const head = await this.env.BUCKET.head(this.stateKey());
				if (!head) throw new Error("R2 backup verification failed");
			} else {
				console.error(JSON.stringify({ event: "backup_failed", status: res.status }));
			}
		} catch (error) {
			console.error(JSON.stringify({ event: "backup_failed", error: String(error) }));
		}
		try {
			const snapshot = await container.snapshotContainer({ name: `ua-${Date.now()}` });
			const record: SnapshotRecord = {
				handle: { id: snapshot.id },
				imageRef: container.images.base,
				backedUpAt: Date.now(),
			};
			await this.ctx.storage.put("snapshot", record);
		} catch (error) {
			console.error(JSON.stringify({ event: "snapshot_failed", error: String(error) }));
			await this.ctx.storage.delete("snapshot");
		}
		// Graceful stop per the Containers docs: SIGTERM, wait, then force.
		container.signal(SIGTERM);
		await Promise.race([container.monitor().catch(() => undefined), delay(STOP_GRACE_MS)]);
		if (container.running) await container.destroy("idle sleep");
	}
}
