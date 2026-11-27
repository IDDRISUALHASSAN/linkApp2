const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";

async function check(name, fn) {
  try {
    await fn();
    console.log("PASS", name);
  } catch (e) {
    console.log("FAIL", name, "-", e.message);
    process.exitCode = 1;
  }
}

check("health", async () => {
  const r = await fetch(`${BASE}/health`);
  if (!r.ok) throw new Error("status " + r.status);
  const body = await r.json();
  if (body.status !== "ok") throw new Error("status field is " + body.status);
  if (body.database !== "connected") throw new Error("database is " + body.database);
});