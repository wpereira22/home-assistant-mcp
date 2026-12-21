// Plain stdout logger (launchd writes it to logs/server.log). Strips control characters and anything token-shaped.
const TOKENISH = /(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})|(\/ha\/)[A-Za-z0-9_-]{32,128}(\/mcp)/g;
export function scrub(s: string): string {
  return String(s).replace(TOKENISH, (_m, jwt, a, b) => (jwt ? '<token>' : `${a}<secret>${b}`)).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');
}
export function log(msg: string): void {
  process.stdout.write(`${new Date().toISOString()} ${scrub(msg).slice(0, 2000)}\n`);
}
