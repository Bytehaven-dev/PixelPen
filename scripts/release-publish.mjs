import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  buildLatestManifest, extractVersionChangelog, releaseDownloads, releaseNames, requireDraft,
} from "./release-manifest.mjs";

const macJob = "build (macos-arm64)";

function releaseApi(env) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: commit, GITHUB_TOKEN: token,
    APP_VERSION: version, APP_TAG: tag } = env;
  if (!repo || !commit || !token || !version || tag !== `v${version}`) {
    throw new Error("Missing or inconsistent release inputs.");
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "PixelPen-Release-Pipeline",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  return { repo, commit, version, tag, headers, api: `https://api.github.com/repos/${repo}` };
}

export async function prepareDraft(env, body, { request = fetch } = {}) {
  const { api, commit, tag, headers } = releaseApi(env);
  if (!body?.trim()) throw new Error(`Missing release notes for ${tag}.`);
  body = body.replaceAll("\r\n", "\n");
  const name = `PixelPen ${tag}`;
  const url = `${api}/releases`;
  const matches = [];
  for (let page = 1; ; page++) {
    const response = await request(`${url}?per_page=100&page=${page}`, { headers });
    if (!response.ok) throw new Error(`Failed to list releases: ${response.status}`);
    const releases = await response.json();
    matches.push(...releases.filter(item => item.tag_name === tag ||
      (item.draft && item.name === name && item.tag_name?.startsWith("untagged-"))));
    if (releases.length < 100) break;
  }
  if (matches.length > 1) throw new Error(`Ambiguous releases for ${tag}.`);

  const [existing] = matches;
  const sameNotes = release => release.name === name && release.body?.replaceAll("\r\n", "\n") === body;
  if (existing) {
    if (!Number.isSafeInteger(existing.id)) throw new Error(`Missing draft ID for ${tag}.`);
    if (existing.tag_name === tag) {
      requireDraft(existing, tag, commit);
      // A normal retry is read-only, even after a lost POST response.
      if (sameNotes(existing)) return existing;
    } else if (existing.draft !== true || existing.target_commitish !== commit ||
        existing.author?.login !== "github-actions[bot]" || !sameNotes(existing)) {
      // Never claim an unrelated draft or create a second copy next to it.
      throw new Error(`Check untagged draft ${existing.id} for ${tag} before retrying.`);
    }
  }

  // A metadata-only PATCH dropped tag_name on a previous GitHub draft.
  // Pin both fields on every write. Only creation sets the publication state.
  const fields = { tag_name: tag, target_commitish: commit, name, body };
  const response = await request(existing ? `${url}/${existing.id}` : url, {
    method: existing ? "PATCH" : "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(existing ? fields : { ...fields, draft: true, prerelease: false }),
  });
  if (!response.ok) throw new Error(`Failed to prepare draft: ${response.status} ${await response.text()}`);
  const saved = await response.json();
  requireDraft(saved, tag, commit);
  if (!Number.isSafeInteger(saved.id) || (existing && saved.id !== existing.id) || !sameNotes(saved)) {
    throw new Error(`Unexpected draft ID or notes for ${tag}.`);
  }
  return saved;
}

// A previous attempt can leave a complete set of files even when hdiutil failed.
// Wait for the job conclusion, including post steps, before touching the draft.
async function waitForMac({ url, headers, env, request, pause }) {
  let lastStatus;
  let nextLog = 0;
  let failures = 0;
  const started = Date.now();
  const deadline = started + 90 * 60_000;
  while (Date.now() < deadline) {
    let response;
    try {
      response = await request(url, { headers, signal: AbortSignal.timeout(30_000) });
      if (response.status >= 500 || response.status === 429) {
        throw new Error(`Actions API returned ${response.status}`);
      }
    } catch (error) {
      if (++failures > 3) throw error;
      console.warn(`Cannot read macOS job (${error.message}), retrying...`);
      await pause(20_000);
      continue;
    }
    if (!response.ok) throw new Error(`Failed to read macOS job: ${response.status}`);
    failures = 0;
    const { jobs } = await response.json();
    const matches = jobs.filter(job => job.name === macJob);
    if (matches.length !== 1) {
      throw new Error(`Expected one ${macJob} in this attempt. Re-run all jobs for this release.`);
    }
    const [job] = matches;
    if (job.head_sha !== env.GITHUB_SHA || String(job.run_id) !== env.GITHUB_RUN_ID ||
        String(job.run_attempt) !== env.GITHUB_RUN_ATTEMPT) {
      throw new Error("macOS job does not match this commit, run and attempt. Re-run all jobs.");
    }
    if (job.status === "completed") {
      if (job.conclusion !== "success") throw new Error(`${macJob} ended with ${job.conclusion}. Leaving the draft unpublished.`);
      console.log(`${macJob} succeeded.`);
      return;
    }
    if (lastStatus !== job.status || Date.now() >= nextLog) {
      const minutes = Math.floor((Date.now() - started) / 60_000);
      console.log(`Waiting for ${macJob} (${job.status}, ${minutes}/90 min)...`);
      lastStatus = job.status;
      nextLog = Date.now() + 5 * 60_000;
    }
    await pause(20_000);
  }
  throw new Error(`Timed out waiting for ${macJob} (${lastStatus}). Re-run all jobs to retry.`);
}

export async function publishRelease(env, { request = fetch, pause = sleep } = {}) {
  const { repo, commit, version, tag, headers, api } = releaseApi(env);
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, RELEASE_ID: id, KEEP_DRAFT: keepDraft } = env;
  if (!runId || !attempt || !id || !["true", "false"].includes(keepDraft)) {
    throw new Error("Missing or inconsistent release inputs.");
  }
  const releaseUrl = `${api}/releases/${id}`;
  await waitForMac({
    url: `${api}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
    headers, env, request, pause,
  });

  async function readDraft() {
    const response = await request(releaseUrl, { headers });
    if (!response.ok) throw new Error(`Failed to fetch release: ${response.status}`);
    const release = await response.json();
    requireDraft(release, tag, commit);
    return release;
  }

  const draft = await readDraft();
  const { installer, macArchive } = releaseNames(version);
  const downloads = releaseDownloads(draft.assets, version);
  const inputs = [...downloads.map(item => item.name), macArchive, installer + ".sig", macArchive + ".sig"];
  function assetId(release, name) {
    const matches = release.assets.filter(item => item.name === name);
    if (matches.length !== 1 || matches[0].state !== "uploaded" || !(matches[0].size > 0)) {
      throw new Error(`Missing, ambiguous or incomplete release asset: ${name}`);
    }
    return matches[0].id;
  }
  const ids = new Map(inputs.map(name => [name, assetId(draft, name)]));
  async function download(name) {
    const res = await request(`${api}/releases/assets/${ids.get(name)}`, {
      headers: { ...headers, Accept: "application/octet-stream" },
    });
    if (!res.ok) throw new Error(`Failed to download ${name}: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  const signatures = new Map();
  for (const name of [installer + ".sig", macArchive + ".sig"]) {
    signatures.set(name, (await download(name)).toString("utf8"));
  }
  const latest = buildLatestManifest({ version, notes: draft.body, assets: draft.assets, signatures, repo, tag });
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const expected = extractVersionChangelog(changelog, version);
  if (expected && latest.notes !== expected) throw new Error("Updater notes differ from CHANGELOG.md.");

  const hashLines = [];
  for (const { name } of downloads) {
    const hash = createHash("sha256").update(await download(name)).digest("hex");
    hashLines.push(`${hash}  ${name}`);
  }

  async function checkUnchanged() {
    const current = await readDraft();
    if (current.body !== draft.body || [...ids].some(([name, id]) => assetId(current, name) !== id)) {
      throw new Error("Release notes or assets changed during finalization.");
    }
    return current;
  }

  const ready = await checkUnchanged();
  const uploadBase = ready.upload_url.replace(/\{\?name,label\}$/, "");
  async function replaceAsset(name, content, type) {
    const existing = ready.assets.find(item => item.name === name);
    if (existing) {
      const del = await request(`${api}/releases/assets/${existing.id}`, { method: "DELETE", headers });
      if (!del.ok) throw new Error(`Failed to delete stale ${name}: ${del.status}`);
    }
    const up = await request(`${uploadBase}?name=${name}`, {
      method: "POST", headers: { ...headers, "Content-Type": type }, body: Buffer.from(content),
    });
    if (!up.ok) throw new Error(`Failed to upload ${name}: ${up.status}`);
    ids.set(name, (await up.json()).id);
    console.log(`Uploaded ${name}`);
  }
  await replaceAsset("latest.json", JSON.stringify(latest, null, 2) + "\n", "application/json");
  await replaceAsset("SHA256SUMS.txt", hashLines.join("\n") + "\n", "text/plain; charset=utf-8");
  await checkUnchanged();
  if (keepDraft === "true") {
    console.log(`Kept release ${id} as draft per workflow_dispatch input.`);
    return;
  }
  const published = await request(releaseUrl, {
    method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ tag_name: tag, name: `PixelPen ${tag}`, draft: false, make_latest: "true" }),
  });
  if (!published.ok) throw new Error(`Failed to publish release: ${published.status}`);
  console.log(`Published ${(await published.json()).html_url}`);
}

if (import.meta.main) await publishRelease(process.env);
