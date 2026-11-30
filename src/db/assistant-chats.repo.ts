import { randomUUID } from "crypto";
import { db } from "./connection";

/**
 * Assistant chats (see schema.ts): the conversations each member has with the house. The dashboard lists a member's
 * own chats and shows a transcript; the live chat of a surface is its newest one that is not closed.
 */
export type ChatSurface = "dashboard" | "voice";
export interface ChatTurn { role: "user" | "assistant"; content: string; ts: string; speakerName?: string }
export interface ChatMeta { id: string; surface: ChatSurface; zone?: string; title: string; startedAt: string; updatedAt: string; closedAt?: string; turnCount: number }
export interface Chat extends Omit<ChatMeta, "turnCount"> { turns: ChatTurn[]; offer?: unknown }

const now = () => new Date().toISOString();
const listStmt = db.prepare("SELECT c.*, (SELECT COUNT(*) FROM assistant_turns t WHERE t.chat_id = c.id) AS n FROM assistant_chats c WHERE c.owner = ? ORDER BY c.updated_at DESC LIMIT 200");
const getStmt = db.prepare("SELECT * FROM assistant_chats WHERE id = ? AND owner = ?");
const liveStmt = db.prepare("SELECT * FROM assistant_chats WHERE owner = ? AND surface = ? AND closed_at IS NULL ORDER BY updated_at DESC LIMIT 1");
const liveZoneStmt = db.prepare("SELECT * FROM assistant_chats WHERE owner = ? AND surface = 'voice' AND zone = ? AND closed_at IS NULL ORDER BY updated_at DESC LIMIT 1");
const insertStmt = db.prepare("INSERT INTO assistant_chats (id, owner, surface, zone, title, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
const touchStmt = db.prepare("UPDATE assistant_chats SET updated_at = ?, offer = ? WHERE id = ?");
const closeStmt = db.prepare("UPDATE assistant_chats SET closed_at = ? WHERE owner = ? AND surface = ? AND closed_at IS NULL");
const closeOneStmt = db.prepare("UPDATE assistant_chats SET closed_at = ? WHERE id = ?");
const deleteStmt = db.prepare("DELETE FROM assistant_chats WHERE id = ? AND owner = ?");
const turnsStmt = db.prepare("SELECT * FROM assistant_turns WHERE chat_id = ? ORDER BY id ASC");
const addTurnStmt = db.prepare("INSERT INTO assistant_turns (chat_id, role, content, speaker_name, ts) VALUES (?, ?, ?, ?, ?)");

const meta = (r: any): ChatMeta => ({ id: r.id, surface: r.surface, zone: r.zone ?? undefined, title: r.title, startedAt: r.started_at,
  updatedAt: r.updated_at, closedAt: r.closed_at ?? undefined, turnCount: r.n ?? 0 });

export class AssistantChatsRepo {
  list(owner: string): ChatMeta[] { return (listStmt.all(owner) as any[]).map(meta); }

  get(id: string, owner: string): Chat | undefined {
    const r = getStmt.get(id, owner) as any;
    if (!r) return undefined;
    const turns = (turnsStmt.all(id) as any[]).map((t) => ({ role: t.role, content: t.content, ts: t.ts, speakerName: t.speaker_name ?? undefined }));
    const { turnCount: _n, ...m } = meta(r);
    return { ...m, turns, offer: r.offer ? JSON.parse(r.offer) : undefined };
  }

  /** The live chat of this member on this surface, started when there is none. A voice chat is per room and goes
   *  stale after `staleMs` without a turn (a new conversation in that room starts a new chat). */
  live(owner: string, surface: ChatSurface, title: string, zone?: string, staleMs?: number): Chat {
    let r = (surface === "voice" && zone ? liveZoneStmt.get(owner, zone) : liveStmt.get(owner, surface)) as any;
    if (r && staleMs && Date.now() - new Date(r.updated_at).getTime() > staleMs) { closeOneStmt.run(now(), r.id); r = undefined; }
    if (!r) {
      const id = randomUUID(); const t = now();
      insertStmt.run(id, owner, surface, zone ?? null, title.trim().slice(0, 60), t, t);
      return this.get(id, owner)!;
    }
    return this.get(r.id, owner)!;
  }

  addTurn(chatId: string, role: "user" | "assistant", content: string, speakerName?: string, offer?: unknown): void {
    const t = now();
    addTurnStmt.run(chatId, role, content, speakerName ?? null, t);
    touchStmt.run(t, offer === undefined || offer === null ? null : JSON.stringify(offer), chatId);
  }

  /** "New chat": the member's live dashboard chat is closed (it stays in the history). */
  closeLive(owner: string, surface: ChatSurface = "dashboard"): void { closeStmt.run(now(), owner, surface); }

  remove(id: string, owner: string): boolean { return deleteStmt.run(id, owner).changes > 0; }
}

export const assistantChatsRepo = new AssistantChatsRepo();
