import { db } from "./connection";
import { slugifyName } from "./guests.repo";

/**
 * Lists + their items (see schema.ts): the household's named lists and notes ("súper", "home depot",
 * "pendientes"). A list is found by its name or slug; adding to a list that does not exist creates it, which
 * is what "apunta leche en la del súper" needs. Items are plain text, oldest first.
 */
export interface ListItem { id: number; text: string; createdAt: string }
export interface List { id: string; name: string; items: ListItem[]; createdAt: string }
/** One item a list held, with how it left (null while it is still on the list). */
export interface ListHistoryRow { id: number; itemId: number | null; list: string; listName: string; text: string; addedAt: string; addedBy: string | null; removedAt: string | null; removedHow: string | null }
export const REMOVED_HOW = ["done", "removed", "undone"] as const;

const listsStmt = db.prepare("SELECT * FROM lists ORDER BY name COLLATE NOCASE ASC");
const listByIdStmt = db.prepare("SELECT * FROM lists WHERE id = ?");
const insertListStmt = db.prepare("INSERT INTO lists (id, name) VALUES (?, ?)");
const deleteListStmt = db.prepare("DELETE FROM lists WHERE id = ?");
const itemsStmt = db.prepare("SELECT * FROM list_items WHERE list_id = ? ORDER BY id ASC");
const insertItemStmt = db.prepare("INSERT INTO list_items (list_id, text) VALUES (?, ?)");
const itemByIdStmt = db.prepare("SELECT * FROM list_items WHERE id = ?");
const deleteItemStmt = db.prepare("DELETE FROM list_items WHERE id = ?");
const clearStmt = db.prepare("DELETE FROM list_items WHERE list_id = ?");
const histAddStmt = db.prepare("INSERT INTO list_history (item_id, list_id, list_name, text, added_at, added_by) VALUES (?, ?, ?, ?, ?, ?)");
const histItemGoneStmt = db.prepare("UPDATE list_history SET removed_at = datetime('now'), removed_how = ? WHERE item_id = ? AND removed_at IS NULL");
const histListGoneStmt = db.prepare("UPDATE list_history SET removed_at = datetime('now'), removed_how = ? WHERE list_id = ? AND removed_at IS NULL");
const histAllStmt = db.prepare("SELECT * FROM list_history ORDER BY id ASC");
const histOfListStmt = db.prepare("SELECT * FROM list_history WHERE list_id = ? ORDER BY id ASC");

function hydrate(row: any): List {
  const items = (itemsStmt.all(row.id) as any[]).map((item) => ({ id: item.id, text: item.text, createdAt: item.created_at }));
  return { id: row.id, name: row.name, items, createdAt: row.created_at };
}

export class ListsRepo {
  list(): List[] { return (listsStmt.all() as any[]).map(hydrate); }

  get(idOrName: string): List | undefined {
    const row = listByIdStmt.get(slugifyName(idOrName)) as any;
    return row ? hydrate(row) : undefined;
  }

  /** The list with this name, created when missing. Throws on an empty / unslugifiable name. */
  ensure(name: string): List {
    const id = slugifyName(name);
    if (!id) throw new Error("list name required");
    if (!listByIdStmt.get(id)) insertListStmt.run(id, name.trim());
    return this.get(id)!;
  }

  /** `by`: who added it (a member's id, 'offer', 'catalina'), kept in the list's history. */
  addItem(listName: string, text: string, by?: string): { list: List; item: ListItem } {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) throw new Error("item text required");
    const list = this.ensure(listName);
    const info = insertItemStmt.run(list.id, trimmed);
    const row = itemByIdStmt.get(info.lastInsertRowid) as any;
    histAddStmt.run(row.id, list.id, list.name, row.text, row.created_at, by ?? null);
    return { list: this.get(list.id)!, item: { id: row.id, text: row.text, createdAt: row.created_at } };
  }

  /** `how` it left the list (REMOVED_HOW), kept in the list's history. */
  removeItem(id: number, how: string = "removed"): boolean {
    const ok = deleteItemStmt.run(id).changes > 0;
    if (ok) histItemGoneStmt.run(how, id);
    return ok;
  }

  clear(idOrName: string): number {
    const list = this.get(idOrName);
    if (!list) return 0;
    histListGoneStmt.run("cleared", list.id);
    return clearStmt.run(list.id).changes;
  }

  remove(idOrName: string): boolean {
    const list = this.get(idOrName);
    if (!list) return false;
    histListGoneStmt.run("list_removed", list.id);
    return deleteListStmt.run(list.id).changes > 0;
  }

  /** Every item a list ever held (all lists when none is named), oldest first. */
  history(idOrName?: string): ListHistoryRow[] {
    const rows = (idOrName ? histOfListStmt.all(slugifyName(idOrName)) : histAllStmt.all()) as any[];
    return rows.map((row) => ({ id: row.id, itemId: row.item_id, list: row.list_id, listName: row.list_name, text: row.text, addedAt: row.added_at, addedBy: row.added_by, removedAt: row.removed_at, removedHow: row.removed_how }));
  }
}

export const listsRepo = new ListsRepo();
