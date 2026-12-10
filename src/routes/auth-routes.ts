import { Express, Request, Response } from "express";
import { usersRepo, UserPrefs } from "../db/users.repo";
import { verifyPassword } from "../auth/passwords";
import { isOwner, requireAuth } from "../auth/middleware";

// ── login / session ───────────────────────────────────────────────────────
function login(req: Request, res: Response) {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "username and password required" });
  }
  const row = usersRepo.getRowByUsername(String(username));
  if (!row || !verifyPassword(String(password), row.pass_hash)) {
    return res.status(401).json({ error: "invalid credentials" });
  }
  const token = usersRepo.createSession(row.id);
  const user = usersRepo.getById(row.id);
  // `owner` tells the dashboard whether to show what is the owner's in Catalina's tab (the harness enforces it either way).
  return res.json({ token, user: user && { ...user, owner: isOwner(user) } });
}

function logout(req: Request, res: Response) {
  const header = req.headers["authorization"];
  const token =
    typeof header === "string" && header.startsWith("Bearer ")
      ? header.slice(7).trim()
      : String(req.headers["x-auth-token"] || "");
  if (token) usersRepo.deleteSession(token);
  res.json({ ok: true });
}

function currentUser(req: Request, res: Response) {
  res.json({ user: req.user && { ...req.user, owner: isOwner(req.user) } });
}

// Self-service password change: the signed-in member proves their current
// password (not just possession of a token) before setting a new one. Service
// -token callers have no `req.user`, so they can't use this route.
function changePassword(req: Request, res: Response) {
  if (!req.user) return res.status(401).json({ error: "unauthorized" });
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: "currentPassword and newPassword required" });
  }
  if (String(newPassword).length < 4) {
    return res.status(400).json({ error: "new password is too short" });
  }
  const row = usersRepo.getRowByUsername(req.user.username);
  if (!row || !verifyPassword(String(currentPassword), row.pass_hash)) {
    return res.status(403).json({ error: "current password is incorrect" });
  }
  usersRepo.setPassword(req.user.id, String(newPassword));
  res.json({ ok: true });
}

// ── household roster (any signed-in member can manage; home LAN) ────────────
function listUsers(_req: Request, res: Response) {
  res.json({ users: usersRepo.list() });
}

function createUser(req: Request, res: Response) {
  const { username, displayName, password, prefs } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "username and password required" });
  }
  try {
    const user = usersRepo.create({
      username: String(username),
      displayName: displayName ? String(displayName) : undefined,
      password: String(password),
      prefs: (prefs as UserPrefs) || {},
    });
    return res.status(201).json({ user });
  } catch (err: any) {
    // UNIQUE(username) or invalid slug.
    return res.status(409).json({ error: err?.message || "could not create user" });
  }
}

function editUser(req: Request, res: Response) {
  const { id } = req.params;
  if (!usersRepo.getById(id)) return res.status(404).json({ error: "not found" });
  const { displayName, prefs, password } = req.body || {};
  if (typeof displayName === "string") usersRepo.updateDisplayName(id, displayName);
  if (prefs && typeof prefs === "object") usersRepo.updatePrefs(id, prefs as UserPrefs);
  if (typeof password === "string" && password) usersRepo.setPassword(id, password);
  return res.json({ user: usersRepo.getById(id) });
}

function removeUser(req: Request, res: Response) {
  const { id } = req.params;
  if (!usersRepo.getById(id)) return res.status(404).json({ error: "not found" });
  // Don't let the roster be emptied — there must always be a way back in.
  if (usersRepo.list().length <= 1) {
    return res.status(409).json({ error: "cannot remove the last user" });
  }
  usersRepo.remove(id);
  return res.json({ ok: true });
}

/**
 * Simple household login. Password + opaque bearer token; a seeded roster
 * managed in the dashboard settings (no public signup). Each user carries a
 * `prefs` blob (JSON) of per-user settings.
 */
export function initAuthRoutes(app: Express) {
  app.post("/auth/login", login);
  app.post("/auth/logout", requireAuth, logout);
  app.get("/auth/me", requireAuth, currentUser);
  app.post("/auth/change-password", requireAuth, changePassword);
  app.get("/auth/users", requireAuth, listUsers);
  app.post("/auth/users", requireAuth, createUser);
  app.patch("/auth/users/:id", requireAuth, editUser);
  app.delete("/auth/users/:id", requireAuth, removeUser);
}
