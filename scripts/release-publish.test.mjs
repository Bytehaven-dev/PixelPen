import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { releaseNames } from "./release-manifest.mjs";
import { publishRelease } from "./release-publish.mjs";

const env = {
  GITHUB_REPOSITORY: "test/PixelPen", GITHUB_RUN_ID: "23", GITHUB_RUN_ATTEMPT: "2",
  GITHUB_SHA: "abcd", GITHUB_TOKEN: "test", RELEASE_ID: "41",
  APP_VERSION: "0.0.1", APP_TAG: "v0.0.1", KEEP_DRAFT: "false",
};
const mac = {
  name: "build (macos-arm64)", head_sha: "abcd", run_id: 23, run_attempt: 2,
  status: "completed", conclusion: "success",
};
const names = releaseNames(env.APP_VERSION);

// Deliberately start with all seven files: uploads can precede macOS verification.
function fixture(...statuses) {
  const api = "https://api.github.com/repos/test/PixelPen";
  const base = "https://uploads.github.com/repos/test/PixelPen/releases/41/assets";
  const draft = {
    draft: true, tag_name: "v0.0.1", target_commitish: "abcd", upload_url: base + "{?name,label}",
    body: "## Changelog\n- Hello\n## Downloads\n- File",
    assets: [...Object.values(names), names.macArchive + ".sig", names.installer + ".sig"]
      .map((name, i) => ({ id: i + 1, name, state: "uploaded", size: name.length })),
  };
  const writes = [];
  const uploads = new Map();
  let polls = 0;
  async function request(url, options) {
    if (url === api + "/actions/runs/23/attempts/2/jobs?per_page=100") {
      const status = statuses[polls++] ?? mac;
      if (typeof status === "number") return new Response(null, { status });
      return Response.json({ jobs: [status] });
    }
    assert.ok(polls > statuses.length || statuses[polls - 1] === mac, "accessed release before macOS succeeded");
    if (!options.method) {
      if (url === api + "/releases/41") return Response.json(draft);
      const asset = draft.assets.find(a => url === api + "/releases/assets/" + a.id);
      assert.ok(asset, url);
      return new Response(asset.name);
    }
    writes.push(options.method);
    if (options.method === "POST") {
      const name = new URL(url).searchParams.get("name");
      assert.equal(url, base + "?name=" + name);
      const asset = { name, id: draft.assets.length + 1, size: options.body.length, state: "uploaded" };
      draft.assets.push(asset);
      uploads.set(name, options.body.toString());
      return Response.json(asset);
    }
    assert.equal(url, api + "/releases/41");
    assert.equal(options.method, "PATCH");
    assert.deepEqual(JSON.parse(options.body), {
      tag_name: "v0.0.1", name: "PixelPen v0.0.1", draft: false, make_latest: "true",
    });
    return Response.json({ html_url: "https://example.test/release" });
  }
  return { request, pause: async () => {}, writes, uploads, draft, polls: () => polls };
}

test("waits for this attempt's macOS verification and publishes once with both signatures and four checksums", async () => {
  const gh = fixture({ ...mac, status: "queued", conclusion: null }, 503,
    { ...mac, status: "in_progress", conclusion: null }, mac);
  await publishRelease(env, gh);
  assert.equal(gh.polls(), 4);
  assert.deepEqual(gh.writes, ["POST", "POST", "PATCH"]);
  const latest = JSON.parse(gh.uploads.get("latest.json"));
  assert.equal(latest.version, env.APP_VERSION);
  assert.equal(latest.notes, "- Hello");
  assert.equal(latest.platforms["darwin-aarch64"].signature, names.macArchive + ".sig");
  assert.equal(latest.platforms["windows-x86_64"].signature, names.installer + ".sig");
  const expected = [names.installer, names.portable, names.plugins, names.dmg].sort()
    .map(name => createHash("sha256").update(name).digest("hex") + "  " + name);
  assert.deepEqual(gh.uploads.get("SHA256SUMS.txt").trim().split("\n"), expected);
});

test("failed, cancelled, missing and unrelated builds cannot promote an apparently complete draft", async () => {
  for (const job of [
    { ...mac, conclusion: "failure" }, { ...mac, conclusion: "cancelled" },
    { ...mac, name: "prepare" }, { ...mac, run_attempt: 1 }, { ...mac, run_id: 22 },
    { ...mac, head_sha: "old" }, 403,
  ]) {
    const gh = fixture(job);
    await assert.rejects(publishRelease(env, gh), /macOS|macos-arm64/);
    assert.deepEqual(gh.writes, []);
    assert.equal(gh.polls(), 1);
  }
});

test("queue timeout leaves the draft alone", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const gh = fixture({ ...mac, status: "queued", conclusion: null });
  gh.pause = async () => t.mock.timers.tick(90 * 60_000);
  await assert.rejects(publishRelease(env, gh), /Timed out/);
  assert.deepEqual(gh.writes, []);
});

test("manual draft builds generate both outputs without publishing", async () => {
  const gh = fixture();
  await publishRelease({ ...env, KEEP_DRAFT: "true" }, gh);
  assert.deepEqual(gh.writes, ["POST", "POST"]);
});

test("published, mismatched or incomplete drafts are never modified", async () => {
  for (const change of [
    draft => { draft.draft = false; },
    draft => { draft.target_commitish = "other"; },
    draft => { draft.assets.pop(); },
    draft => { draft.assets.find(a => a.name === names.macArchive).state = "starter"; },
  ]) {
    const gh = fixture();
    change(gh.draft);
    await assert.rejects(publishRelease(env, gh), /published release|expected commit|incomplete release asset/);
    assert.deepEqual(gh.writes, []);
  }
});

test("an asset replaced during upload prevents the final PATCH", async () => {
  const gh = fixture();
  const request = gh.request;
  gh.request = async (url, options) => {
    const result = await request(url, options);
    if (options.method === "POST") gh.draft.assets[0].id++;
    return result;
  };
  await assert.rejects(publishRelease(env, gh), /changed during finalization/);
  assert.deepEqual(gh.writes, ["POST", "POST"]);
});
