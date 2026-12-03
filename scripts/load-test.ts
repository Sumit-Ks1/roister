/**
 * Load test against a running API (start it with LLM_MOCK=true for a quota-free run).
 *
 *   pnpm gen:csv --rows 30000                 # once
 *   pnpm load-test --csv samples/large-30k.csv [--api http://localhost:4000]
 *
 * Measures: upload + streamed import, preprocessing, full pipeline (mock LLM), peak API RSS (sampled from
 * /healthz), leads-table latency (p50/p95 over filters, deep pages and search) and streamed export.
 */
import { openAsBlob, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parse } from "csv-parse/sync";

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
}
const API = arg("api", process.env.API_URL ?? "http://localhost:4000").replace(/\/$/, "");
const CSV = resolve(arg("csv", "samples/large-30k.csv"));
const ICP = resolve(arg("icp", "docs/requirements/Roister_ICP_v5_market_research_segment.pdf"));

interface Progress {
  status: string;
  stage: string;
  progress: number;
  counters: Record<string, number>;
  error: string | null;
}

const now = () => performance.now();
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, init);
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} → ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}

async function upload(path: string, file: string, type: string): Promise<unknown> {
  const fd = new FormData();
  fd.append("file", await openAsBlob(file, { type }), basename(file));
  return json(path, { method: "PUT", body: fd });
}

function percentile(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

async function main(): Promise<void> {
  const health = await json<{ rssMb: number }>("/healthz");
  const meta = await json<{ mock: boolean }>("/meta");
  console.log(`API ${API} · mock LLM: ${meta.mock} · RSS at start ${health.rssMb} MB`);
  console.log(`CSV ${CSV} (${(statSync(CSV).size / 1048576).toFixed(1)} MB)`);

  // Sample RSS in the background for the whole run.
  let peakRss = health.rssMb;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      try {
        peakRss = Math.max(peakRss, (await json<{ rssMb: number }>("/healthz")).rssMb);
      } catch {
        /* ignore */
      }
      await sleep(500);
    }
  })();

  const { id } = await json<{ id: string }>("/campaigns", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `Load test ${basename(CSV)} ${new Date().toISOString().slice(0, 16)}` }),
  });
  await upload(`/campaigns/${id}/icp`, ICP, "application/pdf");

  const t0 = now();
  const imp = (await upload(`/campaigns/${id}/csv`, CSV, "text/csv")) as {
    totalRows: number;
    imported: number;
    parseErrors: number;
    ms: number;
  };
  const tImport = now() - t0;
  console.log(
    `import: ${imp.imported}/${imp.totalRows} rows, ${imp.parseErrors} parse errors · request ${secs(tImport)} (server ${secs(imp.ms)})`,
  );

  const t1 = now();
  await json(`/campaigns/${id}/start`, { method: "POST" });
  let tPre: number | null = null;
  const stageTimes: Record<string, number> = {};
  let last = "";
  let p: Progress;
  for (;;) {
    p = await json<Progress>(`/campaigns/${id}/progress`);
    if (p.stage !== last) {
      stageTimes[p.stage] = now() - t1;
      last = p.stage;
    }
    if (tPre === null && !["import", "preprocess"].includes(p.stage)) tPre = now() - t1;
    if (["completed", "failed", "cancelled"].includes(p.status)) break;
    await sleep(250);
  }
  const tPipeline = now() - t1;
  if (p.status !== "completed") throw new Error(`campaign ended ${p.status}: ${p.error}`);
  const c = p.counters;
  console.log(`preprocess done after ${secs(tPre ?? 0)} · pipeline ${secs(tPipeline)}`);
  console.log(
    `stages (s since start): ${Object.entries(stageTimes)
      .map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}`)
      .join(", ")}`,
  );

  // Leads table latency.
  const total = (await json<{ total: number }>(`/campaigns/${id}/leads?pageSize=50`)).total;
  const lastPage = Math.max(1, Math.ceil(total / 50));
  const queries = [
    "page=1&pageSize=50",
    `page=${lastPage}&pageSize=50`,
    `page=${Math.ceil(lastPage / 2)}&pageSize=50`,
    "status=qualified&page=1&pageSize=50",
    "status=dropped&page=3&pageSize=50",
    "companyFit=fit&titleFit=no_fit&page=1&pageSize=50",
    "q=smith&page=1&pageSize=50",
    "q=consult&status=qualified&page=1&pageSize=50",
    "sort=company&page=10&pageSize=50",
    "status=dropped_duplicate_email&page=1&pageSize=200",
  ];
  const lat: number[] = [];
  for (let round = 0; round < 10; round++)
    for (const qs of queries) {
      const s = now();
      await json(`/campaigns/${id}/leads?${qs}`);
      lat.push(now() - s);
    }

  // Streamed exports.
  const exports: string[] = [];
  for (const qs of ["", "scope=all"]) {
    const s = now();
    try {
      const r = await fetch(`${API}/campaigns/${id}/export.csv${qs ? `?${qs}` : ""}`);
      const buf = await r.arrayBuffer();
      const rows = (parse(Buffer.from(buf), { bom: true }) as unknown[]).length - 1; // minus header
      exports.push(
        `${qs || "qualified"}: ${rows} rows, ${(buf.byteLength / 1048576).toFixed(1)} MB in ${secs(now() - s)}`,
      );
    } catch (err) {
      // keep the measurements gathered so far (a dropped connection here is reported, not fatal)
      exports.push(`${qs || "qualified"}: failed after ${secs(now() - s)} (${(err as Error).message})`);
    }
  }

  sampling = false;
  await sampler;

  const summary = [
    `| Metric | Result |`,
    `| --- | --- |`,
    `| Rows | ${c.totalRows} (${c.parseErrors} unparseable) |`,
    `| Upload + streamed import | ${secs(tImport)} (server-side import ${secs(imp.ms)}) |`,
    `| Preprocess complete | ${secs(tPre ?? 0)} after start |`,
    `| After cleaning | ${c.afterPreprocess} (blank ${c.blankEmail}, malformed ${c.malformedEmail}, duplicate ${c.duplicateEmail}) |`,
    `| Unique companies / titles | ${c.companiesTotal} / ${c.titlesTotal} |`,
    `| Full pipeline (${meta.mock ? "mock" : "real"} LLM) | ${secs(tPipeline)} |`,
    `| Final qualified | ${c.finalQualified} (personal ${c.personalEmailDropped}, domain mismatch ${c.domainMismatchDropped}) |`,
    `| Leads API latency (${lat.length} req) | p50 ${percentile(lat, 50).toFixed(0)} ms · p95 ${percentile(lat, 95).toFixed(0)} ms |`,
    ...exports.map((e) => `| Export ${e.split(":")[0]} | ${e.split(": ")[1]} |`),
    `| Peak API RSS | ${peakRss} MB |`,
  ].join("\n");
  console.log(`\n${summary}\n\ncampaign ${id}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
