import { expect, test } from "bun:test";
import { createServer } from "node:net";

/** 进程级验证覆盖真实入口；动态端口不占用开发服务，finally 保证退出。 */
test("entrypoint serves explicit demo and shuts down on SIGTERM", async () => {
  const reservation = createServer();
  await new Promise<void>((resolve) =>
    reservation.listen(0, "127.0.0.1", resolve),
  );
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const child = Bun.spawn([process.execPath, "src/server/main.ts"], {
    env: {
      ...process.env,
      METERLEAF_HOST: "127.0.0.1",
      METERLEAF_PORT: String(port),
      METERLEAF_DEMO: "true",
      METERLEAF_LOG_LEVEL: "info",
      METERLEAF_PRICE_BOOK: "",
      METERLEAF_MODEL_ALIASES: "",
      METERLEAF_USD_BASIS: "subscription",
      SUB2API_DATABASE_URL: undefined,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null)
        throw new Error("Server exited before listening");
      try {
        ready = (await fetch(`${url}/api/health`)).ok;
      } catch {}
      if (ready) break;
      await Bun.sleep(25);
    }
    expect(ready).toBe(true);
    const ledger = await fetch(`${url}/api/ledger?days=7`).then((r) =>
      r.json(),
    );
    const legacyLedger = await fetch(
      `${url}/api/ledger?days=7&usdBasis=api`,
    ).then((r) => r.json());
    const legacyView = await fetch(`${url}/api/view?days=7&usdBasis=api`);
    expect(ledger.mode).toBe("demo");
    expect(legacyLedger.records.length).toBe(ledger.records.length);
    expect(
      legacyLedger.records.map((r: { usd: string | null }) => r.usd),
    ).toEqual(ledger.records.map((r: { usd: string | null }) => r.usd));
    expect(legacyView.status).toBe(200);
    expect((await legacyView.json()).mode).toBe("demo");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const events = (await new Response(child.stdout).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.event)).toEqual([
      "config.deprecated_env",
      "server.started",
      "server.stopping",
      "server.stopped",
    ]);
    expect(events[1].mode).toBe("demo");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}, 10_000);

test("entrypoint fails fast at price-book stage when METERLEAF_MODEL_ALIASES points to a missing file", async () => {
  const reservation = createServer();
  await new Promise<void>((resolve) =>
    reservation.listen(0, "127.0.0.1", resolve),
  );
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const child = Bun.spawn([process.execPath, "src/server/main.ts"], {
    env: {
      ...process.env,
      METERLEAF_HOST: "127.0.0.1",
      METERLEAF_PORT: String(port),
      METERLEAF_DEMO: "true",
      METERLEAF_LOG_LEVEL: "info",
      METERLEAF_PRICE_BOOK: "",
      METERLEAF_MODEL_ALIASES: "/nonexistent/meterleaf-model-aliases.json",
      SUB2API_DATABASE_URL: undefined,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    expect(await child.exited).toBe(1);
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    const combined = `${stdout}\n${stderr}`;
    expect(combined).toContain("price-book");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}, 10_000);
