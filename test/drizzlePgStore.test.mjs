/**
 * drizzlePgStore.test.mjs — le store de PROD exercé contre un vrai Postgres en process (PGlite).
 *
 * Avant ce fichier, seul memoryStore était testé : le store drizzle-pg (celui qui tourne en prod)
 * n'avait aucune couverture. Ici : migration.sql jouée telle quelle (idempotence comprise), puis le
 * contrat Store (résolution token, enqueue, poll atomique, requeueStale, reply, audit).
 * Aucun service externe : PGlite = Postgres compilé en WASM, base éphémère en mémoire.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createDrizzlePgStore } from "../src/server/stores/drizzlePgStore.js";

const MIGRATION = fs.readFileSync(new URL("../src/schema/migration.sql", import.meta.url), "utf8");

async function fresh() {
  const client = new PGlite();
  await client.exec(MIGRATION);
  const db = drizzle(client);
  return { client, db, store: createDrizzlePgStore({ db }) };
}

const rows = async (client, q, p = []) => (await client.query(q, p)).rows;

test("migration.sql: rejouable (idempotente)", async () => {
  const { client } = await fresh();
  await client.exec(MIGRATION); // 2e passage : aucun throw
  const cols = await rows(client, "SELECT column_name FROM information_schema.columns WHERE table_name = 'remote_chat_messages'");
  assert.ok(cols.some((c) => c.column_name === "delivered_at"));
  await client.close();
});

test("resolveAccessToken: descripteur + allowList jsonb → strings ; inconnu → null", async () => {
  const { client, store } = await fresh();
  await client.query("INSERT INTO remote_chat_tokens (token, project_id, daily_cap, allow_list) VALUES ($1, $2, $3, $4)", ["tok", "*", 3, JSON.stringify(["a", 2])]);
  const d = await store.resolveAccessToken("tok");
  assert.equal(d.projectId, "*");
  assert.equal(d.dailyCap, 3);
  assert.equal(d.disabled, false);
  assert.deepEqual(d.allowList, ["a", "2"]);
  assert.equal(await store.resolveAccessToken("absent"), null);
  await client.close();
});

test("enqueue → pollNext (FIFO, filtré par projet) → delivered", async () => {
  const { client, store } = await fresh();
  const a = await store.enqueueUserMessage({ projectId: "p1", convId: "c", accessTokenId: null, content: "un" });
  await store.enqueueUserMessage({ projectId: "p2", convId: "c", accessTokenId: null, content: "autre projet" });
  assert.equal(a.status, "queued");
  const got = await store.pollNext({ projectIds: ["p1"] });
  assert.equal(got.id, a.id);
  assert.equal(got.content, "un");
  assert.equal(await store.pollNext({ projectIds: ["p1"] }), null, "plus rien en queued pour p1");
  const [row] = await rows(client, "SELECT status, delivered_at FROM remote_chat_messages WHERE id = $1", [a.id]);
  assert.equal(row.status, "delivered");
  assert.ok(row.delivered_at);
  await client.close();
});

test("requeueStale: delivered trop vieux → queued", async () => {
  const { client, store } = await fresh();
  const m = await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: null, content: "x" });
  await store.pollNext({ projectIds: ["p"] });
  assert.equal(await store.requeueStale({ olderThanMs: 60_000 }), 0, "trop récent → pas re-queué");
  await client.query("UPDATE remote_chat_messages SET delivered_at = now() - interval '10 minutes' WHERE id = $1", [m.id]);
  assert.equal(await store.requeueStale({ olderThanMs: 60_000 }), 1);
  const again = await store.pollNext({ projectIds: ["p"] });
  assert.equal(again.id, m.id);
  await client.close();
});

test("reply ok → done + bulle assistant dans la conversation", async () => {
  const { client, store } = await fresh();
  const m = await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: null, content: "q" });
  await store.pollNext({ projectIds: ["p"] });
  await store.reply({ id: m.id, projectId: "p", convId: "c", reply: "r", costUsd: 0.25 });
  const conv = await store.listConversation({ projectId: "p", convId: "c" });
  assert.equal(conv.length, 2);
  assert.equal(conv[0].status, "done");
  assert.equal(conv[1].role, "assistant");
  assert.equal(conv[1].content, "r");
  await client.close();
});

test("reply: id inconnu → no-op (pas de bulle assistant orpheline)", async () => {
  const { client, store } = await fresh();
  await store.reply({ id: "00000000-0000-0000-0000-000000000000", projectId: "p", convId: "c", reply: "fantôme" });
  assert.equal((await rows(client, "SELECT id FROM remote_chat_messages")).length, 0);
  await client.close();
});

test("reply: 2e reply sur le même id (redelivery) → ignoré, une seule bulle assistant", async () => {
  const { client, store } = await fresh();
  const m = await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: null, content: "q" });
  await store.pollNext({ projectIds: ["p"] });
  await store.reply({ id: m.id, projectId: "p", convId: "c", reply: "première" });
  await store.reply({ id: m.id, projectId: "p", convId: "c", error: "tardive" });
  const conv = await store.listConversation({ projectId: "p", convId: "c" });
  assert.equal(conv.filter((x) => x.role === "assistant").length, 1, "pas de bulle en double");
  assert.equal(conv[0].status, "done", "statut clos non réécrit");
  assert.equal(conv[0].error, null);
  await client.close();
});

test("reply: projectId omis ou divergent → bulle ancrée sur la conversation d'origine", async () => {
  const { client, store } = await fresh();
  const a = await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: null, content: "q1" });
  const b = await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: null, content: "q2" });
  await store.reply({ id: a.id, convId: "c", reply: "sans projectId" }); // NOT NULL project_id : ne doit pas planter
  await store.reply({ id: b.id, projectId: "autre", convId: "ailleurs", reply: "divergent" });
  const conv = await store.listConversation({ projectId: "p", convId: "c" });
  assert.deepEqual(conv.filter((x) => x.role === "assistant").map((x) => x.content).sort(), ["divergent", "sans projectId"]);
  assert.equal((await rows(client, "SELECT id FROM remote_chat_messages WHERE project_id <> 'p'")).length, 0);
  await client.close();
});

test("countTodayByToken + audit", async () => {
  const { client, store } = await fresh();
  const [t] = await rows(client, "INSERT INTO remote_chat_tokens (token, project_id) VALUES ('t', 'p') RETURNING id");
  await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: t.id, content: "1" });
  await store.enqueueUserMessage({ projectId: "p", convId: "c", accessTokenId: t.id, content: "2" });
  assert.equal(await store.countTodayByToken(t.id), 2);
  await store.audit({ projectId: "p", convId: "c", action: "chat.message", detail: { k: 1 } });
  const ev = await rows(client, "SELECT action, detail FROM remote_chat_events");
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].detail, { k: 1 });
  await client.close();
});
