"use strict";
const { execFile } = require("node:child_process");
const { existsSync } = require("node:fs");

// This exact program is also returned as an artifact. Never execute caller code.
const python = String.raw`"""Pass a JSON array of titles on stdin. Last title is held out."""
import collections, json, math, sys
titles = json.load(sys.stdin)
def words(title):
    return title.lower().split()
counts = collections.Counter(w for t in titles[:-1] for w in words(t))
test = words(titles[-1])
total = sum(counts.values())
# Add-one unigram model with one shared unknown token.
denom = total + len(counts) + 1
loss = -sum(math.log((counts[w]+1)/denom) for w in test)/len(test)
print(json.dumps(dict(trainTokens=total, testTokens=len(test), loss=round(loss, 6))))
`;
const parseFeed = String.raw`import json, re, sys, xml.etree.ElementTree as ET
raw = sys.stdin.buffer.read()
if b'<!' in raw or b'\x00' in raw:
    raise ValueError()
feed = ET.fromstring(raw.decode("utf-8"))
atom = "{http://www.w3.org/2005/Atom}"
if feed.tag != atom+"feed":
    raise ValueError()
papers = []
for entry in feed.findall(atom+"entry")[:10]:
    url = entry.findtext(atom+"id", "")
    title = " ".join(entry.findtext(atom+"title", "").split())
    if not re.fullmatch(r"https?://arxiv\.org/abs/\d{4}\.\d{4,5}v\d+", url) or not title:
        raise ValueError()
    papers.append(dict(id=url.split("/")[-1], title=title[:300]))
print(json.dumps(papers))
`;

function run(program, data, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/prlimit", [
      "--cpu=2", "--as=134217728", "--fsize=0", "--core=0", "--nofile=32",
      "--", "/usr/bin/python3", "-I", "-S", "-B", "-c", program,
    ], { cwd: "/", env: {}, signal, timeout: 4000, killSignal: "SIGKILL", maxBuffer: 65536 },
    (err, stdout) => {
      if (err) return reject(new Error("CPU worker failed"));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.on("error", reject);
    child.stdin.end(data);
  });
}

const search = "research.arxiv", train = "compute.title_model";
const invalid = () => { throw Object.assign(Error("invalid_request"), { code: "invalid_request" }); };
const object = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const title = { type: "string", minLength: 1, maxLength: 300 };
const array = (items, minItems = 0) => ({ type: "array", items, minItems, maxItems: 10 });
function descriptor(id) {
  const read = id === search;
  return {
    id, version: 1, schemaVersion: 1, availability: "available",
    title: read ? "Search public arXiv ML papers" : "Train the fixed CPU title model",
    effect: read ? "read" : "execute", resourceKinds: ["project"],
    approvalModes: ["each_action"], reconciliation: "read_only",
    inputSchema: read ? object({ query: { type: "string", maxLength: 80, pattern: "^[A-Za-z0-9][A-Za-z0-9 -]*$" } })
      : object({ titles: array(title, 3) }),
    outputSchema: read ? object({
      papers: array(object({ id: { type: "string" }, title: { ...title } })),
      terms: array({ type: "string" }), python: { type: "string" },
    }) : object({ trainTokens: { type: "integer" }, testTokens: { type: "integer" }, loss: { type: "number" } }),
  };
}

// Trusted provider boundary. No chat session, model credentials or app-supplied executable.
function createResearchProvider({ fetchImpl = fetch } = {}) {
  let nextSearch = 0;
  return {
    catalog: () => [search, train].map(descriptor),
    async execute(id, input, signal) {
      signal.throwIfAborted();
      if (!input || Array.isArray(input) || Object.keys(input).length !== 1) invalid();
      if (id === train) {
        const a = input.titles;
        if (!Array.isArray(a) || a.length < 3 || a.length > 10 ||
            !a.every(s => typeof s === "string" && s.trim() && s.length <= 300 && !/[\x00-\x1f]/.test(s))) invalid();
        return run(python, JSON.stringify(a), signal);
      }
      if (id !== search || typeof input.query !== "string" || input.query.length > 80 ||
          !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(input.query)) invalid();
      if (Date.now() < nextSearch) throw Object.assign(Error("rate"), { code: "budget_exceeded" });
      nextSearch = Date.now() + 3000;
      const url = new URL("https://export.arxiv.org/api/query");
      url.searchParams.set("search_query", 'cat:cs.LG AND ti:"' + input.query + '"');
      url.searchParams.set("max_results", "10");
      const res = await fetchImpl(url, { signal, redirect: "error", credentials: "omit", headers: { Accept: "application/atom+xml" } });
      if (!res.ok) { await res.body?.cancel(); throw Error("arXiv unavailable"); }
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        if ((size += chunk.length) > 524288) throw Error("oversized feed");
        chunks.push(chunk);
      }
      const papers = await run(parseFeed, Buffer.concat(chunks), signal);
      const counts = new Map();
      for (const paper of papers) {
        for (const word of new Set(paper.title.toLowerCase().match(/[a-z]{4,}/g))) {
          if (word.length <= 40 && !["with", "from", "using", "that", "this"].includes(word))
            counts.set(word, (counts.get(word) || 0) + 1);
        }
      }
      const terms = [...counts].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([word]) => word);
      return { papers, terms, python };
    },
  };
}
function installedProvider() {
  return ["/usr/bin/prlimit", "/usr/bin/python3"].every(existsSync) ? createResearchProvider() : undefined;
}
module.exports = { createResearchProvider, installedProvider };
