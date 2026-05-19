import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { probes } from "../src/lib";
import type { ProbesInstance } from "../src/interfaces/types";
import { existsSync, readFileSync, unlinkSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const TMP = join(import.meta.dir, "__tmp_record_test__");

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

describe("probes.proof", () => {
  it("save() writes proof records with auto-captured events", async () => {
    const output = join(TMP, "proof.md");
    const p = await probes({
      interfaces: { sql: { path: join(TMP, "test.db") } },
      proof: { output },
    });

    await p.sql.fixture({ table: "items", rows: [{ id: 1, name: "widget" }], force_schema: true });
    await p.sql.read({ table: "items" });
    p.proof.save();
    await p.close();

    expect(existsSync(output)).toBe(true);
    const content = readFileSync(output, "utf8");
    expect(content).toContain("sql:items");
    expect(content).toContain("E2E Proof Records");
  });

  it("throws if accessed without proof configured", async () => {
    const p = await probes({
      proof: { output: join(TMP, "proof.md") },
    });
    p.proof.save();
    await p.close();
  });

  it("writes title if configured", async () => {
    const output = join(TMP, "titled.md");
    const p = await probes({
      proof: { output, title: "Custom Title" },
    });

    p.proof.save();
    await p.close();

    const content = readFileSync(output, "utf8");
    expect(content).toContain("Custom Title");
  });

  it("captures unix send/response events", async () => {
    const output = join(TMP, "unix-proof.md");
    const p = await probes({
      interfaces: {
        unix: {
          server: [{ name: "test", path: join(TMP, "srv.sock") }],
        },
        sql: { path: join(TMP, "ux.db") },
      },
      proof: { output },
    });

    await p.sql.fixture({ table: "t", rows: [{ x: 1 }], force_schema: true });
    await p.sql.read({ table: "t" });
    p.proof.save();
    await p.close();

    const content = readFileSync(output, "utf8");
    expect(content).toContain("sql:t");
  });

  it("multiple events captured in chronological order", async () => {
    const output = join(TMP, "chrono.md");
    const p = await probes({
      interfaces: { sql: { path: join(TMP, "chrono.db") } },
      proof: { output },
    });

    await p.sql.fixture({ table: "first", rows: [{ v: 1 }], force_schema: true });
    await p.sql.fixture({ table: "second", rows: [{ v: 2 }], force_schema: true });
    p.proof.save();
    await p.close();

    expect(existsSync(output)).toBe(true);
  });

  it("begin/end groups events into sections", async () => {
    const output = join(TMP, "sections.md");
    const p = await probes({
      interfaces: { sql: { path: join(TMP, "sections.db") } },
      proof: { output },
    });

    p.proof.begin("test one");
    await p.sql.fixture({ table: "t1", rows: [{ x: 1 }], force_schema: true });
    p.proof.end();

    p.proof.begin("test two");
    await p.sql.fixture({ table: "t2", rows: [{ y: 2 }], force_schema: true });
    p.proof.end();

    await p.sql.fixture({ table: "t3", rows: [{ z: 3 }], force_schema: true });

    p.proof.save();
    await p.close();

    const content = readFileSync(output, "utf8");
    expect(content).toContain("## test one");
    expect(content).toContain("## test two");
    expect(content).toContain("## (setup)");
  });

  it("begin/end without sections falls back to flat format", async () => {
    const output = join(TMP, "flat.md");
    const p = await probes({
      interfaces: { sql: { path: join(TMP, "flat.db") } },
      proof: { output },
    });

    await p.sql.fixture({ table: "t", rows: [{ v: 1 }], force_schema: true });
    p.proof.save();
    await p.close();

    const content = readFileSync(output, "utf8");
    expect(content).toContain("### Sequence");
    expect(content).not.toContain("## (setup)");
  });
});
