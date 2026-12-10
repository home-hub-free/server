/**
 * /lists — the household's named lists, against the real repo on the in-memory test DB (the guests-routes harness:
 * handlers off a fake app, auth mocked). Covers: adding creates the list, items in order, find by name or slug,
 * remove one item, clear, delete, empty text refused.
 */
jest.mock("../auth/middleware", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));

import { initListsRoutes } from "./lists-routes";

type Handler = (req: any, res: any) => void;
const handlers: Record<string, Handler> = {};
const reg = (method: string) => (path: string, first: any, second?: any) => { handlers[`${method} ${path}`] = second ?? first; };
const fakeApp: any = { get: reg("GET"), post: reg("POST"), patch: reg("PATCH"), put: reg("PUT"), delete: reg("DELETE") };
initListsRoutes(fakeApp);

function call(key: string, req: any = {}) {
  const res: any = { statusCode: 200 };
  res.status = (status: number) => ((res.statusCode = status), res);
  res.json = (body: any) => ((res.body = body), res);
  handlers[key]({ body: {}, params: {}, query: {}, ...req }, res);
  return res;
}

describe("/lists", () => {
  it("adding an item creates the list, and items keep their order", () => {
    expect(call("POST /lists/items", { body: { list: "Súper", text: "leche" } }).body.ok).toBe(true);
    const result = call("POST /lists/items", { body: { list: "super", text: "huevos" } });
    expect(result.body.list.id).toBe("super");
    expect(result.body.list.name).toBe("Súper");
    expect(result.body.list.items.map((item: any) => item.text)).toEqual(["leche", "huevos"]);
  });

  it("makes an empty list by name, and making it again changes nothing", () => {
    const result = call("POST /lists", { body: { name: "Ferretería" } });
    expect(result.body.list).toMatchObject({ id: "ferreteria", name: "Ferretería", items: [] });
    expect(call("POST /lists", { body: { name: "ferreteria" } }).body.list.name).toBe("Ferretería");
    expect(call("POST /lists", { body: { name: "" } }).statusCode).toBe(400);
  });

  it("finds a list by name or slug, and lists every list", () => {
    expect(call("GET /lists/:id", { params: { id: "Súper" } }).body.list.items).toHaveLength(2);
    expect(call("GET /lists").body.lists.map((list: any) => list.id)).toContain("super");
    expect(call("GET /lists/:id", { params: { id: "nada" } }).statusCode).toBe(404);
  });

  it("removes one item, clears a list, deletes a list", () => {
    const list = call("GET /lists/:id", { params: { id: "super" } }).body.list;
    expect(call("DELETE /lists/items/:itemId", { params: { itemId: String(list.items[0].id) } }).body.ok).toBe(true);
    expect(call("GET /lists/:id", { params: { id: "super" } }).body.list.items.map((item: any) => item.text)).toEqual(["huevos"]);
    expect(call("DELETE /lists/:id/items", { params: { id: "super" } }).body.removed).toBe(1);
    expect(call("DELETE /lists/:id", { params: { id: "super" } }).body.ok).toBe(true);
    expect(call("GET /lists/:id", { params: { id: "super" } }).statusCode).toBe(404);
  });

  it("keeps every item a list held: who added it, and when and how it left", () => {
    const add = (text: string, req: any = {}) => call("POST /lists/items", { body: { list: "mandado", text, ...req.body }, ...(req.user ? { user: req.user } : {}) }).body.item.id;
    const milk = add("leche", { user: { id: "ana" } });
    const toppers = add("toppers", { body: { by: "offer" } });
    const bread = add("pan", { body: { by: "catalina" } });
    add("huevo");
    call("DELETE /lists/items/:itemId", { params: { itemId: String(milk) }, user: { id: "ana" } });       // the dashboard's check mark
    call("DELETE /lists/items/:itemId", { params: { itemId: String(toppers) }, query: { how: "undone" } });  // a mistaken yes taken back
    call("DELETE /lists/items/:itemId", { params: { itemId: String(bread) } });                             // taken off by voice
    call("DELETE /lists/:id/items", { params: { id: "mandado" } });
    const history = call("GET /lists/history", { query: { list: "Mandado" } }).body.history;
    expect(history.map((row: any) => [row.text, row.addedBy, row.removedHow])).toEqual([["leche", "ana", "done"], ["toppers", "offer", "undone"], ["pan", "catalina", "removed"], ["huevo", "service", "cleared"]]);
    expect(history.every((row: any) => row.listName === "mandado" && row.removedAt)).toBe(true);
    expect(call("GET /lists/history").body.history.length).toBeGreaterThanOrEqual(4);
  });

  it("refuses an empty item and defaults to «pendientes» without a list name", () => {
    expect(call("POST /lists/items", { body: { list: "x", text: "  " } }).statusCode).toBe(400);
    expect(call("POST /lists/items", { body: { text: "llamar al plomero" } }).body.list.id).toBe("pendientes");
  });
});
