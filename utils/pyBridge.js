import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "..");

export function createTtlCache(maxEntries = 400) {
  const cache = new Map();
  const inflight = new Map();

  return async function remember(key, ttlMs, loader) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    if (inflight.has(key)) return inflight.get(key);

    const task = (async () => {
      try {
        const value = await loader();
        cache.set(key, { at: Date.now(), value });
        if (cache.size > maxEntries) {
          cache.delete(cache.keys().next().value);
        }
        return value;
      } finally {
        inflight.delete(key);
      }
    })();

    inflight.set(key, task);
    return task;
  };
}

export function runPythonJson(relativeScriptPath, args, timeoutMs = 45000) {
  const scriptPath = path.join(BACKEND_ROOT, relativeScriptPath);
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", [scriptPath, ...args], {
      cwd: BACKEND_ROOT,
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      reject(new Error(`${path.basename(relativeScriptPath)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const text = stdout.trim();
      let parsed = null;
      if (text) {
        const lastLine = text.split(/\r?\n/).pop() || text;
        try {
          parsed = JSON.parse(text);
        } catch {
          try {
            parsed = JSON.parse(lastLine);
          } catch {
            parsed = null;
          }
        }
      }

      if (parsed && parsed.ok) {
        resolve(parsed);
        return;
      }
      const msg =
        parsed?.error ||
        stderr.trim().split(/\r?\n/).pop() ||
        `${path.basename(relativeScriptPath)} exited with code ${code}`;
      reject(new Error(msg));
    });
  });
}
