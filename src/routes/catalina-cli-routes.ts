/**
 * The `catalina` command for a dev machine's terminal (harness/cli/catalina): one Python file that talks to Catalina
 * through this hub's /harness door and lends her machine's tools the folder it is started in. Served here so a laptop
 * installs it with one line and updates itself when the box has a newer one:
 *   curl -fsSL http://<hub>:8088/catalina/install | sh
 * Nothing secret is in it (a member signs in from the command itself), so these reads are open like the hub's others.
 */
import { Express, Request, Response } from 'express';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';

const CLI = process.env.CATALINA_CLI || '/opt/home-hub-free/harness/cli/catalina';
const read = () => readFileSync(CLI);

function serveCli(_req: Request, res: Response) {
  try { res.type('text/x-python').send(read()); } catch { res.status(404).send('not here'); }
}

function serveCliVersion(_req: Request, res: Response) {
  try { res.json({ version: createHash('sha256').update(read()).digest('hex') }); } catch { res.status(404).json({ error: 'not here' }); }
}

function serveInstallScript(req: Request, res: Response) {
  const hub = `${req.protocol}://${req.get('host')}`;
  res.type('text/plain').send(`#!/bin/sh
# catalina: installs the command into ~/.local/bin (needs Python 3); run it again to update.
set -e
command -v python3 >/dev/null 2>&1 || { echo "catalina needs python3"; exit 1; }
mkdir -p "$HOME/.local/bin"
curl -fsSL "${hub}/catalina/cli" -o "$HOME/.local/bin/catalina.new"
chmod +x "$HOME/.local/bin/catalina.new" && mv "$HOME/.local/bin/catalina.new" "$HOME/.local/bin/catalina"
mkdir -p "$HOME/.config/catalina"
[ -f "$HOME/.config/catalina/hub" ] || echo "${hub}" > "$HOME/.config/catalina/hub"
echo "catalina installed in $HOME/.local/bin/catalina"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "add it to your PATH: echo 'export PATH=\\"\\$HOME/.local/bin:\\$PATH\\"' >> ~/.zshrc" ;; esac
echo "start it in a project folder: catalina"
`);
}

export function initCatalinaCliRoutes(app: Express) {
  app.get('/catalina/cli', serveCli);
  app.get('/catalina/version', serveCliVersion);
  app.get('/catalina/install', serveInstallScript);
}
