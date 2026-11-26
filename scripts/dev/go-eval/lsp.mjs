// Minimal LSP client over stdio, used only by gen-truth.mjs to talk to
// gopls on the developer machine. Never imported by the benchmark runner.
import { spawn } from "node:child_process";

export function startLsp(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 1;
  const pending = new Map();
  let buffer = Buffer.alloc(0);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const write = (message) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin.write(body);
  };
  const onMessage = (message) => {
    if (message.id !== undefined && message.method) {
      // Server-to-client request (configuration, progress create, ...).
      const result = message.method === "workspace/configuration"
        ? (message.params?.items ?? []).map(() => ({}))
        : null;
      write({ id: message.id, result });
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1] ?? 0);
      if (buffer.length < headerEnd + 4 + length) return;
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
      buffer = buffer.subarray(headerEnd + 4 + length);
      onMessage(JSON.parse(body));
    }
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.on("exit", (code) => {
    for (const { reject } of pending.values()) reject(new Error(`gopls exited (${code}): ${stderr}`));
    pending.clear();
  });
  return {
    request(method, params, timeoutMs = 120000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => (clearTimeout(timer), resolve(v)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        write({ id, method, params });
      });
    },
    notify(method, params) {
      write({ method, params });
    },
    async shutdown() {
      try {
        await this.request("shutdown", null, 10000);
        this.notify("exit", null);
      } catch {
        child.kill();
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      child.kill();
    },
    get stderr() {
      return stderr;
    },
  };
}
