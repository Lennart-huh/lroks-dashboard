// Proxy tussen het LRoks-dashboard en de Anthropic API.
//
// Waarom: de PDF-inlezer riep Anthropic rechtstreeks vanuit de browser aan, en
// daarvoor moest de API-sleutel mee naar de browser. Nu woont de sleutel hier,
// als secret op de server, en komt hij de browser nooit meer in.
//
// Supabase controleert zelf of de aanroeper een geldige login van dit project
// heeft (verify_jwt), dus alleen wie op het dashboard kan inloggen komt hier
// binnen. Zonder die controle zou iedereen die de URL kent op jouw rekening
// kunnen stoken.

const TOEGESTANE_ORIGINS = [
  "https://lennart-huh.github.io",
  "http://localhost:3000",
];

/* Bovengrens op wat één aanroep mag kosten. Een factuur inlezen zit ver onder
   deze grens; hij is er om een tikfout of een vastgelopen lus af te vangen. */
const MAX_TOKENS_PLAFOND = 64000;

function corsHeaders(origin: string | null): Record<string, string> {
  const toegestaan = origin && TOEGESTANE_ORIGINS.includes(origin) ? origin : TOEGESTANE_ORIGINS[0];
  return {
    "access-control-allow-origin": toegestaan,
    "access-control-allow-headers": "authorization, content-type, x-lroks-bron",
    "access-control-allow-methods": "POST, OPTIONS",
    "vary": "origin",
  };
}

function aalVan(authorization: string | null): string | null {
  try {
    const deel = (authorization || "").replace(/^Bearer\s+/i, "").split(".")[1];
    const b64 = deel.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(deel.length / 4) * 4, "=");
    return JSON.parse(atob(b64)).aal ?? null;
  } catch {
    return null;
  }
}

/* Verbruik van één aanroep wegschrijven in api_gebruik (tabblad AI-kosten).
   Met de service-role-sleutel, die Supabase zelf aan elke edge function geeft;
   de app zelf mag in die tabel alleen lezen. Mislukt het, dan gaat het
   antwoord gewoon door naar het dashboard — alleen de regel ontbreekt dan. */
async function logGebruik(model: string, bron: string | null, status: number, tekst: string) {
  try {
    const u = (JSON.parse(tekst) || {}).usage;
    if (!u) return;
    const url = Deno.env.get("SUPABASE_URL"), sr = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !sr) return;
    const r = await fetch(url + "/rest/v1/api_gebruik", {
      method: "POST",
      headers: { "content-type": "application/json", "apikey": sr, "authorization": "Bearer " + sr, "prefer": "return=minimal" },
      body: JSON.stringify({
        model, bron: bron ? bron.slice(0, 40) : null, status,
        input_tokens: u.input_tokens || 0,
        output_tokens: u.output_tokens || 0,
        cache_schrijf: u.cache_creation_input_tokens || 0,
        cache_lees: u.cache_read_input_tokens || 0,
        web_zoek: (u.server_tool_use && u.server_tool_use.web_search_requests) || 0,
      }),
    });
    if (!r.ok) console.error("api_gebruik:", r.status, await r.text());
  } catch (fout) {
    console.error("api_gebruik:", (fout as Error).message);
  }
}

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "content-type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") {
    return json({ error: { message: "Alleen POST" } }, 405, origin);
  }

  // Alleen met tweestapsverificatie (Google Authenticator) erbij. De handtekening
  // van het token is al gecontroleerd door verify_jwt; hier alleen het niveau
  // uitlezen: 'aal1' = alleen wachtwoord, 'aal2' = wachtwoord + code.
  if (aalVan(req.headers.get("authorization")) !== "aal2") {
    return json({ error: { message: "Log opnieuw in met je authenticator-code" } }, 401, origin);
  }

  const sleutel = Deno.env.get("ANTHROPIC_API_KEY");
  if (!sleutel) {
    return json(
      { error: { message: "ANTHROPIC_API_KEY ontbreekt in de secrets van deze functie" } },
      500,
      origin,
    );
  }

  let verzoek: Record<string, unknown>;
  try {
    verzoek = await req.json();
  } catch {
    return json({ error: { message: "Ongeldige JSON in het verzoek" } }, 400, origin);
  }

  /* Plafond afdwingen, ongeacht wat de browser meestuurt. */
  const gevraagd = Number(verzoek.max_tokens ?? 0);
  verzoek.max_tokens = gevraagd > 0 ? Math.min(gevraagd, MAX_TOKENS_PLAFOND) : 4096;

  let antwoord: Response;
  try {
    antwoord = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": sleutel,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(verzoek),
    });
  } catch (fout) {
    return json(
      { error: { message: "Anthropic niet bereikbaar: " + (fout as Error).message } },
      502,
      origin,
    );
  }

  /* Het antwoord van Anthropic ongewijzigd doorgeven — ook bij een foutstatus,
     zodat het dashboard de echte foutmelding kan tonen. */
  const tekst = await antwoord.text();
  let model = String(verzoek.model ?? "");
  try { model = JSON.parse(tekst).model || model; } catch { /* geen JSON */ }
  const loggen = logGebruik(model, req.headers.get("x-lroks-bron"), antwoord.status, tekst);
  // @ts-ignore: EdgeRuntime bestaat alleen in de Supabase-runtime
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(loggen); else await loggen;
  return new Response(tekst, {
    status: antwoord.status,
    headers: { ...corsHeaders(origin), "content-type": "application/json" },
  });
});
