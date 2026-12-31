export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const allowedOrigin = env.ALLOWED_ORIGIN || "*";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": allowedOrigin,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, x-proxy-key",
        },
      });
    }

    // 1. Proxy thumbnail headshot Roblox (cache 1 jam)
    if (request.method === "GET" && url.pathname === "/v1/users/avatar-headshot") {
      const userIds = url.searchParams.get("userIds");
      if (!userIds || !/^\d+(,\d+)*$/.test(userIds)) {
        return new Response(JSON.stringify({ error: "Invalid userIds" }), {
          status: 400,
          headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
        });
      }

      const size = url.searchParams.get("size") || "420x420";
      const format = url.searchParams.get("format") || "Png";
      const isCircular = url.searchParams.get("isCircular") || "false";
      const target = `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userIds}&size=${encodeURIComponent(size)}&format=${encodeURIComponent(format)}&isCircular=${encodeURIComponent(isCircular)}`;

      const cache = caches.default;
      const cacheKey = new Request(target, { method: "GET" });
      let res = await cache.match(cacheKey);

      if (!res) {
        const upstream = await fetch(target, { headers: { accept: "application/json" } });
        const body = await upstream.text();
        res = new Response(body, {
          status: upstream.status,
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=3600",
            "access-control-allow-origin": allowedOrigin,
          },
        });
        if (upstream.ok) {
          ctx.waitUntil(cache.put(cacheKey, res.clone()));
        }
      }
      return res;
    }

    // 2. Relay webhook Discord
    if (
      request.method === "POST" &&
      (url.pathname === "/webhook" || url.pathname === "/webhook/donation")
    ) {
      const auth = request.headers.get("x-proxy-key");
      if (env.PROXY_KEY && auth !== env.PROXY_KEY) {
        return new Response("Unauthorized", { status: 401 });
      }

      const isDonation =
        url.pathname === "/webhook/donation" || url.searchParams.get("type") === "donation";
      const targetWebhook = isDonation
        ? env.DONATION_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL
        : env.DISCORD_WEBHOOK_URL;

      if (!targetWebhook) {
        return new Response("Missing webhook secret", { status: 500 });
      }

      const payload = await request.text();
      const discordRes = await fetch(targetWebhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });

      return new Response(await discordRes.text(), {
        status: discordRes.status,
        headers: { "access-control-allow-origin": allowedOrigin },
      });
    }

    // 3. Webhook Saweria -> simpan ke KV
    if (request.method === "POST" && url.pathname === "/saweria") {
      if (env.SAWERIA_WEBHOOK_SECRET) {
        const token =
          request.headers.get("x-saweria-token") ||
          url.searchParams.get("token") ||
          request.headers.get("x-proxy-key");
        if (token !== env.SAWERIA_WEBHOOK_SECRET) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
          });
        }
      }

      if (!env.SAWERIA_KV) {
        return new Response(JSON.stringify({ error: "SAWERIA_KV binding missing" }), {
          status: 500,
          headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
        });
      }

      try {
        const data = await request.json();
        const donatorName = String(data.donator_name || data.name || "Anonim").trim() || "Anonim";
        const amount = Number(data.amount_raw ?? data.amount ?? 0);

        if (!Number.isFinite(amount) || amount <= 0) {
          return new Response(JSON.stringify({ ok: true, ignored: true }), {
            status: 200,
            headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
          });
        }

        const raw = await env.SAWERIA_KV.get("top_donors", "json");
        const donors = raw && typeof raw === "object" ? raw : {};
        const key = donatorName.toLowerCase();

        if (donors[key]) {
          donors[key].total = Number(donors[key].total || 0) + amount;
          donors[key].name = donatorName;
          donors[key].last_message = String(data.message ?? donors[key].last_message ?? "");
          donors[key].updated_at = new Date().toISOString();
        } else {
          donors[key] = {
            name: donatorName,
            total: amount,
            last_message: String(data.message ?? ""),
            updated_at: new Date().toISOString(),
          };
        }

        await env.SAWERIA_KV.put("top_donors", JSON.stringify(donors));

        return new Response(JSON.stringify({ ok: true, donator: donors[key] }), {
          status: 200,
          headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: "Invalid JSON", detail: String(err) }), {
          status: 400,
          headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
        });
      }
    }

    // 4. GET Leaderboard Saweria
    if (request.method === "GET" && url.pathname === "/saweria/leaderboard") {
      if (!env.SAWERIA_KV) {
        return new Response(JSON.stringify({ error: "SAWERIA_KV binding missing" }), {
          status: 500,
          headers: { "content-type": "application/json", "access-control-allow-origin": allowedOrigin },
        });
      }

      const limitParam = Number(url.searchParams.get("limit") || 15);
      const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 50) : 15;

      const raw = await env.SAWERIA_KV.get("top_donors", "json");
      const donors = raw && typeof raw === "object" ? raw : {};

      const sorted = Object.values(donors)
        .sort((a, b) => Number(b.total || 0) - Number(a.total || 0))
        .slice(0, limit);

      return new Response(JSON.stringify(sorted), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": allowedOrigin,
          "cache-control": "public, max-age=15",
        },
      });
    }

    return new Response("Not Found", {
      status: 404,
      headers: { "access-control-allow-origin": allowedOrigin },
    });
  },
};
