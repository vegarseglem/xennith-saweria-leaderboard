const SAWERIA_DISCORD_CHANNEL_ID = "1579745063536300042";

function formatRupiahWIB(amount) {
  const n = Math.round(Number(amount) || 0);
  return "Rp. " + n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function formatWaktuWIB(iso) {
  return (
    new Date(iso).toLocaleString("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }) + " WIB"
  );
}

function extractRobloxUsernameFromMessage(message, donatorName) {
  const tagged = String(message || "").match(/(?:rbx:|@)([A-Za-z0-9_]{2,20})\b/i);
  if (tagged) return tagged[1];

  const cleanName = String(donatorName || "").trim();
  if (/^[A-Za-z0-9_]{3,20}$/.test(cleanName) && !/^(anonim|anonymous|guest|someguy|admin)$/i.test(cleanName)) {
    return cleanName;
  }
  return null;
}

async function fetchRobloxBustUrl(username) {
  if (!username) return null;
  try {
    const userRes = await fetch("https://users.roblox.com/v1/usernames/users", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }),
    });
    if (!userRes.ok) return null;
    const userData = await userRes.json();
    const userId = userData?.data?.[0]?.id;
    if (!userId) return null;

    const thumbRes = await fetch(
      `https://thumbnails.roblox.com/v1/users/avatar-bust?userIds=${userId}&size=150x150&format=Png&isCircular=false`,
      { headers: { accept: "application/json" } }
    );
    if (!thumbRes.ok) return null;
    const thumbData = await thumbRes.json();
    return thumbData?.data?.[0]?.imageUrl || null;
  } catch (_) {
    return null;
  }
}

async function sendSaweriaToDiscord(env, { donatorName, amount, total, message, updatedAt }) {
  const rbxUser = extractRobloxUsernameFromMessage(message, donatorName);
  const avatarUrl = await fetchRobloxBustUrl(rbxUser);

  const embed = {
    title: "Donasi Saweria Masuk",
    color: 0xef4444,
    fields: [
      { name: "Donatur", value: donatorName || "Anonim", inline: true },
      { name: "Nominal Donasi", value: formatRupiahWIB(amount), inline: true },
      { name: "Total Akumulasi", value: formatRupiahWIB(total), inline: true },
      { name: "Pesan", value: (message || "-").slice(0, 1024), inline: false },
      { name: "Waktu", value: formatWaktuWIB(updatedAt), inline: true },
    ],
    footer: { text: `Xennith Tech • Channel ${SAWERIA_DISCORD_CHANNEL_ID}` },
    timestamp: updatedAt,
  };

  if (rbxUser) {
    embed.fields.splice(1, 0, { name: "Roblox", value: `@${rbxUser}`, inline: true });
  }
  if (avatarUrl) {
    embed.thumbnail = { url: avatarUrl };
  }

  if (env.DISCORD_BOT_TOKEN) {
    const botRes = await fetch(
      `https://discord.com/api/v10/channels/${SAWERIA_DISCORD_CHANNEL_ID}/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        },
        body: JSON.stringify({ embeds: [embed] }),
      }
    );
    if (botRes.ok) return;
    console.error("Discord Bot API error:", botRes.status, await botRes.text());
  }

  const targetWebhook =
    env.SAWERIA_DISCORD_WEBHOOK_URL || env.DONATION_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL;
  if (!targetWebhook) return;

  const hookRes = await fetch(targetWebhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "Xennith Saweria",
      embeds: [embed],
    }),
  });
  if (!hookRes.ok) {
    console.error("Discord Webhook error:", hookRes.status, await hookRes.text());
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const allowedOrigin = env.ALLOWED_ORIGIN || "*";

    const corsHeaders = {
      "access-control-allow-origin": allowedOrigin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, x-proxy-key, x-saweria-token",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1. Proxy thumbnail headshot Roblox (cache 1 jam)
    if (request.method === "GET" && url.pathname === "/v1/users/avatar-headshot") {
      const userIds = url.searchParams.get("userIds");
      if (!userIds || !/^\d+(,\d+)*$/.test(userIds)) {
        return new Response(JSON.stringify({ error: "Invalid userIds" }), {
          status: 400,
          headers: { "content-type": "application/json", ...corsHeaders },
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
            ...corsHeaders,
          },
        });
        if (upstream.ok) {
          ctx.waitUntil(cache.put(cacheKey, res.clone()));
        }
      }
      return res;
    }

    // 1b. Lookup username Roblox -> userId + avatar/karakter thumbnail (cache edge)
    if (request.method === "GET" && url.pathname === "/roblox/avatar") {
      const username = (url.searchParams.get("username") || "").trim();
      const rawType = url.searchParams.get("type");
      const type =
        rawType === "bust"
          ? "avatar-bust"
          : rawType === "full"
            ? "avatar"
            : "avatar-headshot";
      const size =
        type === "avatar"
          ? "420x420"
          : type === "avatar-bust"
            ? "150x150"
            : "420x420";

      if (!/^[A-Za-z0-9_]{2,20}$/.test(username)) {
        return new Response(JSON.stringify({ found: false, imageUrl: null }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=300",
            ...corsHeaders,
          },
        });
      }

      const cache = caches.default;
      const cacheKey = new Request(
        `${url.origin}/roblox/avatar?u=${encodeURIComponent(username.toLowerCase())}&t=${type}`,
        { method: "GET" }
      );
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedHeaders = new Headers(cached.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => cachedHeaders.set(k, v));
        return new Response(cached.body, {
          status: cached.status,
          headers: cachedHeaders,
        });
      }

      let payload = { found: false, userId: null, username, imageUrl: null };
      try {
        const userRes = await fetch("https://users.roblox.com/v1/usernames/users", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }),
        });

        if (userRes.ok) {
          const userData = await userRes.json();
          const match = userData?.data?.[0];
          if (match?.id) {
            const thumbUrl = `https://thumbnails.roblox.com/v1/users/${type}?userIds=${match.id}&size=${size}&format=Png&isCircular=false`;
            const thumbRes = await fetch(thumbUrl, { headers: { accept: "application/json" } });
            if (thumbRes.ok) {
              const thumbData = await thumbRes.json();
              const img = thumbData?.data?.[0]?.imageUrl || null;
              if (img) {
                payload = {
                  found: true,
                  userId: match.id,
                  username: match.name,
                  imageUrl: img,
                };
              }
            }
          }
        }
      } catch (_) {
        // Biarkan payload default found: false
      }

      const res = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": payload.found ? "public, max-age=86400" : "public, max-age=600",
          ...corsHeaders,
        },
      });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }

    // 2. Relay webhook Discord
    if (
      request.method === "POST" &&
      (url.pathname === "/webhook" || url.pathname === "/webhook/donation")
    ) {
      const auth = request.headers.get("x-proxy-key");
      if (env.PROXY_KEY && auth !== env.PROXY_KEY) {
        return new Response("Unauthorized", { status: 401, headers: corsHeaders });
      }

      const isDonation =
        url.pathname === "/webhook/donation" || url.searchParams.get("type") === "donation";
      const targetWebhook = isDonation
        ? env.DONATION_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL
        : env.DISCORD_WEBHOOK_URL;

      if (!targetWebhook) {
        return new Response("Missing webhook secret", { status: 500, headers: corsHeaders });
      }

      const payload = await request.text();
      const discordRes = await fetch(targetWebhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });

      return new Response(await discordRes.text(), {
        status: discordRes.status,
        headers: corsHeaders,
      });
    }

    // 3. Webhook Saweria -> simpan ke KV + kirim notifikasi Discord
    if (request.method === "POST" && url.pathname === "/saweria") {
      if (env.SAWERIA_WEBHOOK_SECRET) {
        const token =
          request.headers.get("x-saweria-token") ||
          url.searchParams.get("token") ||
          request.headers.get("x-proxy-key");
        if (token !== env.SAWERIA_WEBHOOK_SECRET) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json", ...corsHeaders },
          });
        }
      }

      if (!env.SAWERIA_KV) {
        return new Response(JSON.stringify({ error: "SAWERIA_KV binding missing" }), {
          status: 500,
          headers: { "content-type": "application/json", ...corsHeaders },
        });
      }

      try {
        const data = await request.json();
        const donatorName = String(data.donator_name || data.name || "Anonim").trim() || "Anonim";
        const amount = Number(data.amount_raw ?? data.amount ?? 0);

        if (!Number.isFinite(amount) || amount <= 0) {
          return new Response(JSON.stringify({ ok: true, ignored: true }), {
            status: 200,
            headers: { "content-type": "application/json", ...corsHeaders },
          });
        }

        const raw = await env.SAWERIA_KV.get("top_donors", "json");
        const donors = raw && typeof raw === "object" ? raw : {};
        const key = donatorName.toLowerCase();
        const incomingMessage = String(data.message ?? "").trim();

        if (donors[key]) {
          donors[key].total = Number(donors[key].total || 0) + amount;
          donors[key].name = donatorName;
          if (incomingMessage) {
            donors[key].last_message = incomingMessage;
          }
          donors[key].updated_at = new Date().toISOString();
        } else {
          donors[key] = {
            name: donatorName,
            total: amount,
            last_message: incomingMessage,
            updated_at: new Date().toISOString(),
          };
        }

        await env.SAWERIA_KV.put("top_donors", JSON.stringify(donors));

        ctx.waitUntil(
          sendSaweriaToDiscord(env, {
            donatorName,
            amount,
            total: donors[key].total,
            message: donors[key].last_message,
            updatedAt: donors[key].updated_at,
          })
        );

        return new Response(JSON.stringify({ ok: true, donator: donors[key] }), {
          status: 200,
          headers: { "content-type": "application/json", ...corsHeaders },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: "Invalid JSON", detail: String(err) }), {
          status: 400,
          headers: { "content-type": "application/json", ...corsHeaders },
        });
      }
    }

    // 4. GET Leaderboard Saweria
    if (request.method === "GET" && url.pathname === "/saweria/leaderboard") {
      if (!env.SAWERIA_KV) {
        return new Response(JSON.stringify({ error: "SAWERIA_KV binding missing" }), {
          status: 500,
          headers: { "content-type": "application/json", ...corsHeaders },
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
          "cache-control": "public, max-age=15",
          ...corsHeaders,
        },
      });
    }

    // 5. Fallback ke static assets (public/index.html, public/og.svg)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: corsHeaders });
  },
};
