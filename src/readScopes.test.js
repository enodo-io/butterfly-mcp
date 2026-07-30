// Which API key each read tool sends is a correctness property, not a
// performance detail: the public key makes the Butterfly API hide structural
// rows that carry no published post, so reading a freshly configured property
// with the public key returns empty lists for types/flags/categories/terms
// that demonstrably exist.
//
// These tests boot the real server over stdio against a stub Butterfly API and
// assert the key that actually arrives on the wire, per endpoint.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PUBLIC_KEY = "publickey0000000000000000000000";
const PRIVATE_KEY = "privatekey000000000000000000000";

// Minimal JSON:API stub. Records every request, and mimics the one behaviour
// that matters here: the public key hides rows with no attached published post.
function startStubApi() {
  const seen = [];

  const rows = {
    "/v1/types": [
      { id: "article", type: "type", attributes: { name: "Article" } },
    ],
    "/v1/flags": [{ id: "news", type: "flag", attributes: { name: "News" } }],
    "/v1/taxonomies": [
      { id: "tags", type: "taxonomy", attributes: { name: "Tags" } },
    ],
    "/v1/categories": [
      { id: "1", type: "category", attributes: { name: "Tonight" } },
    ],
    "/v1/authors": [{ id: "ada", type: "author", attributes: { name: "Ada" } }],
    "/v1/taxonomies/tags/relationships/terms": [
      { id: "mars", type: "term<tags>", attributes: { name: "Mars" } },
    ],
    "/v1/customstyles": [],
    "/v1/blocktemplates": [],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const key = req.headers["x-butterfly-key"];
    seen.push({ path: url.pathname, key });

    const isAdmin = key === PRIVATE_KEY;

    // Admin-only endpoints, exactly like the real API.
    if (
      (url.pathname === "/v1/types" || url.pathname === "/v1/flags") &&
      !isAdmin
    ) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [
            {
              status: 401,
              title: "Unauthorized",
              detail: "Private key required",
            },
          ],
        }),
      );
      return;
    }

    const data = rows[url.pathname];
    if (data === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ errors: [{ status: 404, detail: "not found" }] }),
      );
      return;
    }

    // The published-post join: the public key sees nothing on a property that
    // has no articles yet.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({ data: isAdmin ? data : [], included: [], meta: {} }),
    );
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        seen,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function connectServer(apiUrl) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(import.meta.dirname, "index.js")],
    // Spawn outside the repo so a developer's local .env cannot leak in.
    cwd: os.tmpdir(),
    env: {
      PATH: process.env.PATH,
      PUBLIC_API_URL: apiUrl,
      PUBLIC_API_KEY: PUBLIC_KEY,
      PRIVATE_API_KEY: PRIVATE_KEY,
    },
  });
  await client.connect(transport);
  return client;
}

function payload(result) {
  return JSON.parse(result.content[0].text);
}

function keyUsedFor(seen, pathname) {
  const hit = seen.filter((r) => r.path === pathname);
  assert.ok(hit.length > 0, `no request recorded for ${pathname}`);
  return hit.at(-1).key;
}

test("get_property_context reads every section with the admin key", async () => {
  const api = await startStubApi();
  const client = await connectServer(api.url);

  try {
    const snapshot = payload(
      await client.callTool({ name: "get_property_context", arguments: {} }),
    );

    // The regression: these came back as [] because the public key was used
    // and the 401/empty response was swallowed by a bare .catch().
    assert.deepEqual(
      snapshot.types.map((t) => t.slug),
      ["article"],
      "types must not be empty when the property has types",
    );
    assert.deepEqual(
      snapshot.flags.map((f) => f.slug),
      ["news"],
    );
    assert.deepEqual(
      snapshot.categories.map((c) => c.id),
      ["1"],
    );
    assert.deepEqual(snapshot.taxonomies, [{ slug: "tags", terms: ["mars"] }]);
    assert.equal(snapshot.warnings, undefined, "no section should have failed");

    for (const endpoint of [
      "/v1/types",
      "/v1/flags",
      "/v1/taxonomies",
      "/v1/categories",
      "/v1/taxonomies/tags/relationships/terms",
    ]) {
      assert.equal(
        keyUsedFor(api.seen, endpoint),
        PRIVATE_KEY,
        `${endpoint} must be read with the admin key`,
      );
    }
  } finally {
    await client.close();
    await api.close();
  }
});

test("get_property_context reports a failed section instead of showing it empty", async () => {
  // Point the server at a port with nothing behind it: every read fails.
  const client = await connectServer("http://127.0.0.1:1");

  try {
    const snapshot = payload(
      await client.callTool({ name: "get_property_context", arguments: {} }),
    );
    assert.deepEqual(snapshot.types, []);
    assert.ok(Array.isArray(snapshot.warnings), "warnings must be present");
    assert.ok(
      snapshot.warnings.some((w) => w.startsWith("types:")),
      `expected a warning for types, got ${JSON.stringify(snapshot.warnings)}`,
    );
  } finally {
    await client.close();
  }
});

test("list_authors / list_terms default to the public key, admin on include_unused", async () => {
  const api = await startStubApi();
  const client = await connectServer(api.url);

  try {
    // Default: public path preserved (the published-post join is intentional,
    // so consumer sites never render empty archive pages).
    const defaultAuthors = payload(
      await client.callTool({ name: "list_authors", arguments: {} }),
    );
    assert.equal(keyUsedFor(api.seen, "/v1/authors"), PUBLIC_KEY);
    assert.deepEqual(defaultAuthors.data, []);

    // Opt-in: admin key, so an author created before any article is visible.
    const allAuthors = payload(
      await client.callTool({
        name: "list_authors",
        arguments: { include_unused: true },
      }),
    );
    assert.equal(keyUsedFor(api.seen, "/v1/authors"), PRIVATE_KEY);
    assert.deepEqual(
      allAuthors.data.map((a) => a.id),
      ["ada"],
    );

    const termsPath = "/v1/taxonomies/tags/relationships/terms";

    await client.callTool({
      name: "list_terms",
      arguments: { taxonomy: "tags" },
    });
    assert.equal(keyUsedFor(api.seen, termsPath), PUBLIC_KEY);

    const allTerms = payload(
      await client.callTool({
        name: "list_terms",
        arguments: { taxonomy: "tags", include_unused: true },
      }),
    );
    assert.equal(keyUsedFor(api.seen, termsPath), PRIVATE_KEY);
    assert.deepEqual(
      allTerms.data.map((t) => t.id),
      ["mars"],
    );
  } finally {
    await client.close();
    await api.close();
  }
});

test("list_categories keeps reading with the admin key", async () => {
  const api = await startStubApi();
  const client = await connectServer(api.url);

  try {
    const categories = payload(
      await client.callTool({ name: "list_categories", arguments: {} }),
    );
    assert.equal(keyUsedFor(api.seen, "/v1/categories"), PRIVATE_KEY);
    assert.deepEqual(
      categories.data.map((c) => c.id),
      ["1"],
    );
  } finally {
    await client.close();
    await api.close();
  }
});
