import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { releaseNames } from "./release-manifest.mjs";
import { prepareDraft, publishRelease } from "./release-publish.mjs";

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

test("retry reuses the same draft after a lost response and pins the tag on edits and recovery", async () => {
  const api = "https://api.github.com/repos/test/PixelPen/releases";
  const older = Array.from({ length: 100 }, (_, i) => ({ tag_name: "old-" + i }));
  const writes = [];
  let draft;
  async function request(url, { method, body }) {
    if (!method) {
      if (url === api + "?per_page=100&page=1") return Response.json(older);
      assert.equal(url, api + "?per_page=100&page=2");
      return Response.json(draft ? [draft] : []);
    }
    writes.push(method);
    const fields = JSON.parse(body);
    assert.equal(fields.tag_name, env.APP_TAG);
    assert.equal(fields.target_commitish, env.GITHUB_SHA);
    if (method === "POST") {
      assert.equal(url, api);
      assert.equal(fields.draft, true);
      assert.equal(draft, undefined);
      draft = { ...fields, id: 41, author: { login: "github-actions[bot]" } };
      throw new Error("Lost POST response");
    }
    assert.equal(method, "PATCH");
    assert.equal(url, api + "/41");
    assert.equal(fields.draft, undefined);
    Object.assign(draft, fields);
    return Response.json(draft);
  }
  const prepare = body => prepareDraft(env, body, { request });
  await assert.rejects(prepare("First\nnotes"), /Lost POST/);
  draft.assets = [{ id: 12 }];
  assert.equal((await prepare("First\r\nnotes")).id, 41);
  assert.deepEqual(writes, ["POST"]);
  assert.equal((await prepare("Updated")).body, "Updated");
  draft.tag_name = "untagged-0026e610d8a8c752f4c9";
  assert.equal((await prepare("Updated")).tag_name, env.APP_TAG);
  assert.deepEqual((await prepare("Updated")).assets, [{ id: 12 }]);
  assert.deepEqual(writes, ["POST", "PATCH", "PATCH"]);
});

test("preparation refuses ambiguous or unrelated releases and checks GitHub's reply before building", async () => {
  const draft = { id: 41, name: "PixelPen " + env.APP_TAG, tag_name: env.APP_TAG,
    draft: true, target_commitish: env.GITHUB_SHA, body: "Notes" };
  const orphan = { ...draft, tag_name: "untagged-abc", author: { login: "github-actions[bot]" } };
  for (const items of [
    [draft, orphan], [draft, draft], [orphan, orphan], [{ ...draft, draft: false }],
    [{ ...draft, target_commitish: "other" }], [{ ...orphan, target_commitish: "other" }],
    [{ ...orphan, author: { login: "maintainer" } }], [{ ...orphan, body: "Edited" }],
  ]) {
    let writes = 0;
    await assert.rejects(prepareDraft(env, draft.body, { request: async (_, { method }) => {
      if (method) writes++;
      return Response.json(items);
    } }), /Ambiguous|published|expected commit|Check untagged/);
    assert.equal(writes, 0);
  }
  for (const changed of [{ tag_name: "untagged-abc" }, { target_commitish: "other" },
    { id: 42 }, { body: "Stale" }, { draft: false }]) {
    const writes = [];
    await assert.rejects(prepareDraft(env, draft.body, { request: async (_, { method }) => {
      if (!method) return Response.json([orphan]);
      writes.push(method);
      return Response.json({ ...draft, ...changed });
    } }), /published|expected commit|Unexpected draft/);
    assert.deepEqual(writes, ["PATCH"]);
  }
});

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
