#!/usr/bin/env node
// Ask npm whether it will let this workflow publish every package, before publishing any.
//
// A release publishes with no stored token. GitHub signs a statement of which workflow is
// running, npm exchanges it for a short-lived token, and it does so only for a package whose
// settings on npmjs.com name that workflow. Two things make that worth checking first:
//
//   - npm does not check those settings when they are saved, and `npm publish` only logs a
//     failed exchange. The first sign of a wrong one is a publish that stops.
//   - The packages go out one at a time, and a published version cannot be taken back. One
//     wrong setting would leave a release half on npm.
//
// So this performs the same exchange `npm publish` does, for every package, and refuses unless
// all of them succeed. It publishes nothing and prints no token.
//
// What it cannot see: whether a package's settings allow `npm publish` or only staging. npm
// says no more than that the exchange succeeded.
//
// `--self-test` runs it against a stand-in for GitHub and npm, and checks that it still refuses.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REGISTRY = "https://registry.npmjs.org/";
/** The first npm that can publish this way. */
const MIN_NPM = [11, 5, 1];

/** Every package this repo publishes, read from the packages rather than listed again here. */
function publishedPackages() {
  return readdirSync(join(ROOT, "packages"))
    .map((dir) => join(ROOT, "packages", dir, "package.json"))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, "utf8")))
    .filter((manifest) => manifest.private !== true)
    .map((manifest) => manifest.name)
    .sort();
}

function npmIsTooOld(version) {
  const parts = version.trim().split(/[.-]/).map(Number);
  for (const [i, min] of MIN_NPM.entries()) {
    if (parts[i] !== min) return !(parts[i] > min);
  }
  return false;
}

/** The reasons a publish would fail, empty when there are none. */
async function problems({ names, npmVersion, env, registry }) {
  if (names.length === 0) return ["Found no packages to publish."];
  if (npmIsTooOld(npmVersion)) {
    return [`npm ${npmVersion.trim()} is too old; this needs ${MIN_NPM.join(".")} or newer.`];
  }
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    return ["GitHub offered no identity. This runs in a workflow with `id-token: write`."];
  }

  const url = new URL(requestUrl);
  url.searchParams.append("audience", `npm:${new URL(registry).hostname}`);
  const signed = await fetch(url, { headers: { authorization: `Bearer ${requestToken}` } });
  const identity = signed.ok ? (await signed.json()).value : undefined;
  if (!identity) return [`GitHub would not sign an identity for this run (${signed.status}).`];

  const refused = await Promise.all(
    names.map(async (name) => {
      const path = `/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`;
      const response = await fetch(new URL(path, registry), {
        method: "POST",
        headers: { authorization: `Bearer ${identity}` },
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.token) return undefined;
      return `${name}: npm refused (${response.status}${body.message ? `, ${body.message}` : ""}).`;
    }),
  );
  return refused.filter((reason) => reason !== undefined);
}

async function selfTest() {
  let refuse = new Set();
  let tokenless = new Set();
  let signs = true;
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://stand-in");
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    seen.push(`${req.method} ${url.pathname}${url.search} ${req.headers.authorization}`);
    if (url.pathname === "/identity") return signs ? reply(200, { value: "signed" }) : reply(403, {});
    const name = decodeURIComponent(url.pathname.split("/package/")[1] ?? "");
    if (refuse.has(name)) return reply(404, { message: "no trusted publisher" });
    return reply(200, tokenless.has(name) ? {} : { token: "secret-token" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const registry = `http://127.0.0.1:${server.address().port}/`;
  const names = publishedPackages();
  const good = {
    names,
    npmVersion: "11.5.1",
    registry,
    env: { ACTIONS_ID_TOKEN_REQUEST_URL: `${registry}identity?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "ask" },
  };
  const last = names.at(-1);

  const failures = [];
  const expect = async (label, input, matches) => {
    const found = await problems(input);
    if (!matches(found)) failures.push(`${label}: got ${JSON.stringify(found)}`);
    if (found.some((reason) => reason.includes("secret-token"))) failures.push(`${label}: printed a token`);
  };
  const one = (pattern) => (found) => found.length === 1 && pattern.test(found[0]);

  await expect("every package trusted", good, (found) => found.length === 0);
  const asked = names.map((n) => `POST /-/npm/v1/oidc/token/exchange/package/${n.replace("/", "%2f")} Bearer signed`);
  if (!seen.includes("GET /identity?v=1&audience=npm%3A127.0.0.1 Bearer ask")) failures.push("asked GitHub wrongly");
  if (!asked.every((request) => seen.includes(request))) failures.push("did not ask npm about every package");

  refuse = new Set([last]);
  await expect("one package not trusted", good, one(new RegExp(`^${last}: npm refused \\(404, no trusted`)));
  refuse = new Set();
  tokenless = new Set([last]);
  await expect("accepted, but no token", good, one(/npm refused \(200\)/));
  tokenless = new Set();
  signs = false;
  await expect("GitHub will not sign", good, one(/would not sign.*403/));
  signs = true;
  await expect("no id-token permission", { ...good, env: {} }, one(/offered no identity/));
  await expect("no packages", { ...good, names: [] }, one(/no packages/));
  for (const old of ["10.9.9", "11.4.9", "11.5.0"]) {
    await expect(`npm ${old}`, { ...good, npmVersion: old }, one(/too old/));
  }
  for (const recent of ["11.5.1", "11.21.3", "12.0.0"]) {
    await expect(`npm ${recent}`, { ...good, npmVersion: recent }, (found) => found.length === 0);
  }
  server.close();
  return failures;
}

if (process.argv.includes("--self-test")) {
  const failures = await selfTest();
  for (const failure of failures) console.error(`  ${failure}`);
  console.log(failures.length === 0 ? "Self-test passed: it refuses what npm would." : "SELF-TEST FAILED");
  process.exitCode = failures.length === 0 ? 0 : 1;
} else {
  const names = publishedPackages();
  const npmVersion = execFileSync("npm", ["--version"], { encoding: "utf8" });
  const found = await problems({ names, npmVersion, env: process.env, registry: REGISTRY });
  for (const reason of found) console.error(`::error::${reason}`);
  if (found.length === 0) console.log(`npm will let this workflow publish all ${names.length} packages.`);
  process.exitCode = found.length === 0 ? 0 : 1;
}
