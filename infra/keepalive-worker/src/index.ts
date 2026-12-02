/**
 * Keep-alive for the Render free web service (it sleeps after 15 min without inbound HTTP).
 * A Cron Trigger pings GET {API_URL}/healthz every 10 min. /healthz never touches the database,
 * so this keeps the API warm without keeping Neon's compute awake.
 */
interface Env {
  API_URL: string;
}

async function ping(env: Env): Promise<Response> {
  const started = Date.now();
  const res = await fetch(`${env.API_URL.replace(/\/$/, "")}/healthz`, {
    headers: { "user-agent": "roister-keepalive" },
  });
  console.log(`keepalive ${res.status} in ${Date.now() - started} ms`);
  return res;
}

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(ping(env).then(() => undefined));
  },
  // Manual check: open the worker URL to trigger one ping and see the API's answer.
  async fetch(_req: Request, env: Env): Promise<Response> {
    const res = await ping(env);
    return new Response(await res.text(), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  },
} satisfies ExportedHandler<Env>;
