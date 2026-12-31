import assert from "node:assert/strict";
import { test } from "node:test";
import { DirectSends } from "../src/directSend.ts";

test("a delayed PDF locks Enter and click through submission; errors release the session", async () => {
  const sends = new DirectSends();
  const pdf = Promise.withResolvers(), response = Promise.withResolvers();
  let parses = 0, calls = 0;
  const submit = () => sends.run("A", async sending => {
    parses++;
    await pdf.promise;
    sending();
    calls++;
    await response.promise;
  }, () => {});
  const first = submit();
  await submit();
  assert.equal(sends.phase("A"), "preparing");
  assert.equal(parses, 1);
  await sends.run("B", async () => {}, () => {});
  pdf.resolve();
  await Promise.resolve();
  assert.equal(sends.phase("A"), "sending");
  await submit();
  response.resolve();
  await first;
  assert.equal(calls, 1);
  await assert.rejects(sends.run("A", async () => { throw Error("PDF"); }, () => {}), /PDF/);
  await submit();
  assert.equal(calls, 2);
});
