import { db } from "./connection";
import { slugifyName } from "./guests.repo";

/**
 * Lists + their items (see schema.ts): the household's named lists and notes ("súper", "home depot",
 * "pendientes"). A list is found by its name or slug; adding to a list that does not exist creates it, which
 * is what "apunta leche en la del súper" needs. Items are plain text, oldest first.
 */
export interface ListItem { id: number; text: string; createdAt: string }
export interface List { id: string; name: string; items: ListItem[]; createdAt: string }

const listsStmt = db.prepare("SELECT * FROM lists ORDER BY name COLLATE NOCASE ASC");
const listByIdStmt = db.prepare("SELECT * FROM lists WHERE id = ?");
const insertListStmt = db.prepare("INSERT INTO lists (id, name) VALUES (?, ?)");
const deleteListStmt = db.prepare("DELETE FROM lists WHERE id = ?");
const itemsStmt = db.prepare("SELECT * FROM list_items WHERE list_id = ? ORDER BY id ASC");
const insertItemStmt = db.prepare("INSERT INTO list_items (list_id, text) VALUES (?, ?)");
const itemByIdStmt = db.prepare("SELECT * FROM list_items WHERE id = ?");
const deleteItemStmt = db.prepare("DELETE FROM list_items WHERE id = ?");
const clearStmt = db.prepare("DELETE FROM list_items WHERE list_id = ?");

function hydrate(row: any): List {
  const items = (itemsStmt.all(row.id) as any[]).map((i) => ({ id: i.id, text: i.text, createdAt: i.created_at }));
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

  addItem(listName: string, text: string): { list: List; item: ListItem } {
    const t = String(text ?? "").trim();
    if (!t) throw new Error("item text required");
    const list = this.ensure(listName);
    const info = insertItemStmt.run(list.id, t);
    const row = itemByIdStmt.get(info.lastInsertRowid) as any;
    return { list: this.get(list.id)!, item: { id: row.id, text: row.text, createdAt: row.created_at } };
  }

  removeItem(id: number): boolean { return deleteItemStmt.run(id).changes > 0; }

  clear(idOrName: string): number {
    const l = this.get(idOrName);
    return l ? clearStmt.run(l.id).changes : 0;
  }

  remove(idOrName: string): boolean {
    const l = this.get(idOrName);
    return l ? deleteListStmt.run(l.id).changes > 0 : false;
  }
}

export const listsRepo = new ListsRepo();
