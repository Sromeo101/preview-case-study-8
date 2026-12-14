const express = require("express");
const path = require("node:path");
const dns = require("node:dns").promises;
const { isIP } = require("node:net");
const { Agent, fetch } = require("undici");
const ipaddr = require("ipaddr.js");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));

const saved = [
  {
    url: "https://example.edu/robotics",
    title: "Robotics club",
    snippet: "Shop hours, ride board, and the missing hex-driver thread."
  },
  {
    url: "https://example.edu/film",
    title: "Film society",
    snippet: "Thursday screening in the basement theater. Bring a chair."
  }
];

function extract(html) {
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [, ""])[1].trim();
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    title: title || text.slice(0, 60) || "Untitled",
    snippet: text.slice(0, 240)
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

class BlockedDestination extends Error {}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 5;
const maxBytes = 1024 * 1024;
const globalIPv6 = ipaddr.parseCIDR("2000::/3");
const extraReserved = [
  "192.0.0.0/24",
  "192.88.99.0/24",
  "2001::/23",
  "3fff::/20"
].map((range) => ipaddr.parseCIDR(range));

function publicAddress(address) {
  const ip = ipaddr.process(address);
  const kind = ip.kind();

  return (
    ip.range() === "unicast" &&
    (kind === "ipv4" || ip.match(globalIPv6)) &&
    !extraReserved.some((range) => range[0].kind() === kind && ip.match(range))
  );
}

function checkedUrl(value, base) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    throw new BlockedDestination();
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    (isIP(host) ? !publicAddress(host) : !host.replace(/\.$/, "").includes("."))
  ) {
    throw new BlockedDestination();
  }

  return url;
}

function lookupPublicAddress(host, options, callback) {
  // Validate the addresses that the socket will actually use.
  dns.lookup(host, { all: true }).then((answers) => {
    if (!answers.length || answers.some(({ address }) => !publicAddress(address))) {
      callback(new BlockedDestination());
      return;
    }

    if (options.all) {
      callback(null, answers);
      return;
    }

    callback(null, answers[0].address, answers[0].family);
  }, callback);
}

const dispatcher = new Agent({ connect: { lookup: lookupPublicAddress } });

async function readPreviewBody(response) {
  if (!response.body) return "";

  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("Preview response is too large.");
    chunks.push(Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function fetchPreview(value) {
  let url = checkedUrl(value);
  const signal = AbortSignal.timeout(8000);

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const response = await fetch(url, { dispatcher, redirect: "manual", signal });
    const location = response.headers.get("location");

    if (!redirectStatuses.has(response.status) || !location) {
      return { status: response.status, body: await readPreviewBody(response) };
    }

    await response.body?.cancel();
    if (redirects === maxRedirects) throw new Error("Too many redirects.");
    url = checkedUrl(location, url);
  }
}

app.post("/preview", async (req, res) => {
  const url = String(req.body.url || "").trim();

  if (!url) {
    return res.status(400).send(page("Paste a URL.", saved, null));
  }

  try {
    const { status, body } = await fetchPreview(url);
    const card = { url, ...extract(body), status };
    res.send(page(null, saved, card));
  } catch (err) {
    if (err instanceof BlockedDestination || err.cause instanceof BlockedDestination) {
      return res.status(400).send(page("Use a public HTTP or HTTPS URL.", saved, null));
    }
    res.status(502).send(page("Could not fetch that URL.", saved, null));
  }
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(error, cards, fresh) {
  const list = cards
    .map(
      (card) => `<article class="card"><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.snippet)}</p><p class="url">${escapeHtml(card.url)}</p></article>`
    )
    .join("");

  const result = fresh
    ? `<article class="card fresh"><p class="status">${fresh.status}</p><h2>${escapeHtml(fresh.title)}</h2><p>${escapeHtml(fresh.snippet)}</p><p class="url">${escapeHtml(fresh.url)}</p></article>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Preview</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/"><span class="mark">Pv</span><span><strong>Preview</strong><em>Club link cards</em></span></a>
    </header>
    <main>
      <section class="hero">
        <h1>Paste a club URL. Get a card.</h1>
        <p class="lede">Preview fetches the page and keeps the title and the first lines. No account required.</p>
      </section>
      <form method="post" action="/preview" class="stack">
        <label><span>URL</span><input name="url" type="url" placeholder="https://..." required></label>
        <button type="submit">Preview</button>
      </form>
      ${error ? `<p class="flash">${escapeHtml(error)}</p>` : ""}
      ${result}
      <h2 class="section">Saved cards</h2>
      ${list}
    </main>
    <footer>Preview is unofficial. It only reads what the URL returns.</footer>
  </div>
</body>
</html>`;
}

const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => {
  console.log(`Preview listening on ${port}`);
});