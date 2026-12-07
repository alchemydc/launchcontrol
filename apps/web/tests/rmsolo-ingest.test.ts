import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "@/generated/prisma/client";
import { ingestRmsoloEvent } from "@/lib/rmsolo-ingest";
import type { ParsedEntry, ParsedRmsoloEvent } from "@/lib/rmsolo-parse";
import type { RmsoloIndexRow } from "@/lib/rmsolo-index-pdf";

// Ported from archive (feat/rmsolo-ingest @ 12edd82, apps/web/tests/rmsolo-ingest.test.ts),
// adapted to the League model: every ingest here targets the default (pca-rmr) league —
// seeded with a "PCA Classic" ScoringSystem by the league-foundation migration, so
// resolveOrCreateSeason's auto-create path (invoked with no --league) has a preset to
// snapshot, same as ingestAxdb. Class assertions now also pin CarClass.leagueId — see
// tests/rmsolo-ingest-league-targeting.test.ts for cross-league isolation.
//
// Unique per-file DB path (not the shared test.db) so this file's beforeAll
// (rmSync + `prisma migrate deploy`) can't race another test file's DB reset
// when vitest runs test files concurrently — see admin-events.test.ts,
// driver-history.test.ts, combined-event.test.ts, season-leaderboard.test.ts.
const TEST_DB_PATH = resolve(__dirname, "..", "test-rmsolo-ingest.db");
const TEST_DB_URL = "file:./test-rmsolo-ingest.db";

let prisma: PrismaClient;
let leagueId: number;

beforeAll(async () => {
  rmSync(TEST_DB_PATH, { force: true });
  execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: resolve(__dirname, ".."),
    env: { ...process.env, DATABASE_URL: TEST_DB_URL },
    stdio: "pipe",
  });
  const adapter = new PrismaLibSql({ url: TEST_DB_URL });
  prisma = new PrismaClient({ adapter });
  const league = await prisma.league.findUniqueOrThrow({ where: { slug: "pca-rmr" } });
  leagueId = league.id;
});

afterAll(async () => {
  await prisma.$disconnect();
  rmSync(TEST_DB_PATH, { force: true });
});

const parsed: ParsedRmsoloEvent = {
  title: "Summer 2026#1",
  classCodes: ["AS"],
  entries: [
    {
      classCode: "AS", position: 1, trophy: true, carNumber: "88", altCarNumber: null,
      firstName: "Alex", lastName: "Driver", carDescription: "2003 Chevrolet Corvette Z06",
      hometown: "Faketown, CO", bestSeconds: 42.298,
      runs: [
        { seconds: 43.969, cones: 0, disposition: "CLEAN" },
        { seconds: 42.908, cones: 1, disposition: "CLEAN" },
        { seconds: 42.298, cones: 0, disposition: "CLEAN" },
      ],
    },
    {
      classCode: "AS", position: 2, trophy: false, carNumber: "44", altCarNumber: "88",
      firstName: "Alexa", lastName: "Driver", carDescription: null, hometown: null,
      bestSeconds: 45.001,
      runs: [
        { seconds: 45.001, cones: 0, disposition: "CLEAN" },
        { seconds: 44.0, cones: 0, disposition: "DNF" },
      ],
    },
  ],
};

describe("ingestRmsoloEvent", () => {
  it("creates event, classes (league-scoped), drivers with redacted initials, entries, runs", async () => {
    const result = await ingestRmsoloEvent({ parsed, sha256: "abc123", date: "2026-04-18" }, prisma);
    expect(result.status).toBe("ingested");
    expect(result.event.slug).toBe("2026-04-18-summer-2026-1");

    const drivers = await prisma.driver.findMany({ orderBy: { id: "asc" } });
    expect(drivers).toHaveLength(2); // same last name, different first → distinct identityHash
    expect(drivers[0]).toMatchObject({ firstName: "Alex", lastInitial: "D." });
    expect(drivers[0]!.memberNum).toBeNull();
    expect(drivers[0]!.nameOnlyHash).not.toBeNull();

    const entries = await prisma.entry.findMany({ include: { runs: true, class: true } });
    expect(entries).toHaveLength(2);
    const alex = entries.find((e) => e.carNumber === "88")!;
    expect(alex.runs).toHaveLength(3);
    expect(alex.runs[1]).toMatchObject({ rawTimeMs: 42908, cones: 1, disposition: "CLEAN" });
    expect(alex.bestCommittedRunNumber).toBe(3); // run 3 = printed Best 42.298
    expect(Number(alex.class.paxIndex)).toBeGreaterThan(0.7); // from RMSOLO_PAX table
    expect(alex.class.leagueId).toBe(leagueId); // CarClass is league-scoped

    // The event's season resolved (auto-created) under the target league, for the event's year.
    const event = await prisma.event.findUniqueOrThrow({ where: { id: alex.eventId } });
    const season = await prisma.season.findUniqueOrThrow({ where: { id: event.seasonId } });
    expect(season.leagueId).toBe(leagueId);
    expect(season.year).toBe(2026);
  });

  it("DNF runs store null rawTimeMs", async () => {
    await ingestRmsoloEvent({ parsed, sha256: "abc123", date: "2026-04-18" }, prisma);
    const dnf = await prisma.run.findFirst({ where: { disposition: "DNF" } });
    expect(dnf!.rawTimeMs).toBeNull();
  });

  it("is idempotent on sha", async () => {
    await ingestRmsoloEvent({ parsed, sha256: "abc123", date: "2026-04-18" }, prisma);
    const again = await ingestRmsoloEvent({ parsed, sha256: "abc123", date: "2026-04-18" }, prisma);
    expect(again.status).toBe("unchanged");
  });

  it("re-ingests (replaces entries) when sha changes for the same slug", async () => {
    await ingestRmsoloEvent({ parsed, sha256: "abc123", date: "2026-04-18" }, prisma);
    const changed = structuredClone(parsed);
    changed.entries[0]!.runs.push({ seconds: 41.0, cones: 0, disposition: "CLEAN" });
    changed.entries[0]!.bestSeconds = 41.0;
    const result = await ingestRmsoloEvent({ parsed: changed, sha256: "def456", date: "2026-04-18" }, prisma);
    expect(result.status).toBe("ingested");
    const drivers = await prisma.driver.findMany();
    expect(drivers).toHaveLength(2); // same identityHash → no duplicate drivers
  });

  it("leaves bestCommittedRunNumber null for unreconciled (e.g. PAX-indexed run-group) entries and warns once", async () => {
    // A third entry whose printed Best (10.0) matches neither raw nor penalized
    // given its own runs — real "M"/"N"/"S"/"P"/"X" run-group headings print a
    // PAX-indexed Best like this (see rmsolo-pax.ts). It must not block the
    // other two entries (which do reconcile) from ingesting normally.
    const withIndexed = structuredClone(parsed);
    withIndexed.classCodes = [...withIndexed.classCodes, "M"];
    withIndexed.entries.push({
      classCode: "M", position: 1, trophy: false, carNumber: "77", altCarNumber: null,
      firstName: "Max", lastName: "Modified", carDescription: null, hometown: null,
      bestSeconds: 10.0,
      runs: [
        { seconds: 20.0, cones: 0, disposition: "CLEAN" },
        { seconds: 19.0, cones: 0, disposition: "CLEAN" },
      ],
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ingestRmsoloEvent({ parsed: withIndexed, sha256: "unreconciled1", date: "2026-04-18" }, prisma);
    expect(result.status).toBe("ingested");

    // Exactly one warning about the unreconciled entry itself — other warnings
    // (e.g. rmsolo-pax's "no PAX factor for class 'M'", since this synthetic
    // class code has no real-world factor) are unrelated and may also fire.
    const unreconciledWarnings = warnSpy.mock.calls.filter(([msg]) => typeof msg === "string" && msg.includes("could not reconcile"));
    expect(unreconciledWarnings).toHaveLength(1);
    // Surnames are redacted to an initial in log output (PR #99 review) —
    // production logs must never be the one place a full surname escapes.
    expect(unreconciledWarnings[0]![0]).toMatch(/M\/Max M\./);
    expect(unreconciledWarnings[0]![0]).not.toContain("Modified");
    warnSpy.mockRestore();

    const maxEntry = await prisma.entry.findFirst({ where: { carNumber: "77" } });
    expect(maxEntry!.bestCommittedRunNumber).toBeNull();

    const alexEntry = await prisma.entry.findFirst({ where: { carNumber: "88" } });
    expect(alexEntry!.bestCommittedRunNumber).toBe(3); // unaffected — still reconciles normally
  });

  it("gives distinct blank-name ('anonymous') entries in the same class distinct drivers, keyed by car number", async () => {
    // Real Full PDFs print entries with a car number and a full run set but no
    // name/car description/hometown at all (confirmed against ss1-0418_Full.pdf
    // DS class, cars #33 and #3). Both must ingest as real, distinct results.
    const withAnonymous = structuredClone(parsed);
    withAnonymous.entries.push(
      {
        classCode: "AS", position: 3, trophy: false, carNumber: "33", altCarNumber: null,
        firstName: "", lastName: "", carDescription: null, hometown: null,
        bestSeconds: 45.349,
        runs: [
          { seconds: 47.419, cones: 1, disposition: "CLEAN" },
          { seconds: 45.734, cones: 0, disposition: "CLEAN" },
          { seconds: 45.402, cones: 0, disposition: "CLEAN" },
          { seconds: 45.349, cones: 0, disposition: "CLEAN" },
          { seconds: 46.741, cones: 1, disposition: "CLEAN" },
          { seconds: 45.693, cones: 0, disposition: "CLEAN" },
        ],
      },
      {
        classCode: "AS", position: 5, trophy: false, carNumber: "3", altCarNumber: null,
        firstName: "", lastName: "", carDescription: null, hometown: null,
        bestSeconds: 47.736,
        runs: [
          { seconds: 51.386, cones: 0, disposition: "CLEAN" },
          { seconds: 52.045, cones: 0, disposition: "CLEAN" },
          { seconds: 49.225, cones: 0, disposition: "DNF" },
          { seconds: 47.797, cones: 1, disposition: "CLEAN" },
          { seconds: 48.234, cones: 0, disposition: "CLEAN" },
          { seconds: 47.736, cones: 0, disposition: "CLEAN" },
        ],
      },
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ingestRmsoloEvent({ parsed: withAnonymous, sha256: "anon1", date: "2026-04-18" }, prisma);
    expect(result.status).toBe("ingested");

    const anonWarnings = warnSpy.mock.calls.filter(
      ([msg]) => typeof msg === "string" && msg.includes("printed no driver name"),
    );
    expect(anonWarnings).toHaveLength(1);
    expect(anonWarnings[0]![0]).toMatch(/2 entries/);
    warnSpy.mockRestore();

    const driver33 = await prisma.driver.findFirst({ where: { lastInitial: "#33" } });
    const driver3 = await prisma.driver.findFirst({ where: { lastInitial: "#3" } });
    expect(driver33).toMatchObject({ firstName: "Unknown", lastInitial: "#33" });
    expect(driver3).toMatchObject({ firstName: "Unknown", lastInitial: "#3" });
    expect(driver33!.id).not.toBe(driver3!.id); // distinct drivers, not collapsed to one

    const entry33 = await prisma.entry.findFirst({ where: { carNumber: "33" }, include: { runs: true } });
    expect(entry33!.driverId).toBe(driver33!.id);
    expect(entry33!.runs).toHaveLength(6);
    expect(entry33!.bestCommittedRunNumber).toBe(4); // printed Best 45.349 = run 4

    const entry3 = await prisma.entry.findFirst({ where: { carNumber: "3" }, include: { runs: true } });
    expect(entry3!.driverId).toBe(driver3!.id);
    expect(entry3!.runs).toHaveLength(6);
    expect(entry3!.bestCommittedRunNumber).toBe(6); // printed Best 47.736 = run 6 (a DNF sits at run 3)
  });

  it("is idempotent on sha for events containing anonymous entries", async () => {
    const withAnonymous = structuredClone(parsed);
    withAnonymous.entries.push({
      classCode: "AS", position: 3, trophy: false, carNumber: "33", altCarNumber: null,
      firstName: "", lastName: "", carDescription: null, hometown: null,
      bestSeconds: 45.349,
      runs: [{ seconds: 45.349, cones: 0, disposition: "CLEAN" }],
    });
    await ingestRmsoloEvent({ parsed: withAnonymous, sha256: "anon2", date: "2026-04-18" }, prisma);
    const again = await ingestRmsoloEvent({ parsed: withAnonymous, sha256: "anon2", date: "2026-04-18" }, prisma);
    expect(again.status).toBe("unchanged");
  });
});

describe("run-group paxClass derivation", () => {
  // An "X" run-group section prints PAX-indexed Best values. The driver's
  // underlying class is never printed, but factor = printedBest / bestPenalizedRaw
  // recovers it: 33.460 / 40.024 = 0.83600 → AST (see nearestPaxClass).
  const withRunGroup: ParsedRmsoloEvent = {
    title: "Summer 2026#9",
    classCodes: ["AS", "X"],
    entries: [
      {
        classCode: "AS", position: 1, trophy: true, carNumber: "1", altCarNumber: null,
        firstName: "Alice", lastName: "Fast", carDescription: null, hometown: null,
        bestSeconds: 40.0,
        runs: [
          { seconds: 40.0, cones: 0, disposition: "CLEAN" },
          { seconds: 41.0, cones: 0, disposition: "CLEAN" },
        ],
      },
      {
        classCode: "AS", position: 2, trophy: false, carNumber: "2", altCarNumber: null,
        firstName: "Bob", lastName: "Quick", carDescription: null, hometown: null,
        bestSeconds: 41.5,
        runs: [{ seconds: 41.5, cones: 0, disposition: "CLEAN" }],
      },
      {
        classCode: "X", position: 1, trophy: true, carNumber: "198", altCarNumber: null,
        firstName: "David", lastName: "Fauth", carDescription: null, hometown: null,
        bestSeconds: 33.46, // 40.024 × 0.836 (AST) — indexed Best, unreconcilable as raw
        runs: [
          { seconds: 40.024, cones: 0, disposition: "CLEAN" },
          { seconds: 41.787, cones: 1, disposition: "CLEAN" },
        ],
      },
    ],
  };

  it("assigns the derived class as paxClass while the entered class stays the run group", async () => {
    await ingestRmsoloEvent({ parsed: withRunGroup, sha256: "paxderive1", date: "2026-09-01" }, prisma);
    const entry = await prisma.entry.findFirst({
      where: { carNumber: "198", event: { slug: "2026-09-01-summer-2026-9" } },
      include: { class: true, paxClass: true },
    });
    expect(entry!.class.code).toBe("X");
    expect(entry!.paxClass.code).toBe("AST");
    expect(Number(entry!.paxClass.paxIndex)).toBe(0.836);
    expect(entry!.paxClass.leagueId).toBe(leagueId);
  });

  it("reconciled entries keep paxClass = entered class", async () => {
    const entry = await prisma.entry.findFirst({
      where: { carNumber: "1", event: { slug: "2026-09-01-summer-2026-9" } },
      include: { class: true, paxClass: true },
    });
    expect(entry!.paxClass.code).toBe("AS");
  });
});

describe("Entry.paxIndexApplied snapshot", () => {
  // The run-group derivation event (carNumber 198 → paxClass AST @ 0.836,
  // fallback entries → paxClass = entered class) is ingested in the block above,
  // so by now the DB holds both normal-class entries and a derived-factor one.
  it("stamps paxIndexApplied equal to the resolved paxClass factor for every entry", async () => {
    const entries = await prisma.entry.findMany({ include: { paxClass: true } });
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.paxIndexApplied, `entry ${e.id} should carry paxIndexApplied`).not.toBeNull();
      expect(Number(e.paxIndexApplied)).toBeCloseTo(Number(e.paxClass.paxIndex), 6);
    }
  });

  it("stamps the derived run-group factor (not 1.0) on the paxClass-derived entry", async () => {
    const entry = await prisma.entry.findFirstOrThrow({
      where: { carNumber: "198", event: { slug: "2026-09-01-summer-2026-9" } },
      include: { paxClass: true },
    });
    expect(Number(entry.paxIndexApplied)).toBeCloseTo(0.836, 6);
    expect(entry.paxClass.code).toBe("AST");
  });

  it("snapshot survives a later factor change", async () => {
    const entry = await prisma.entry.findFirstOrThrow({ include: { paxClass: true } });
    const before = Number(entry.paxIndexApplied);
    await prisma.carClass.update({ where: { id: entry.paxClassId }, data: { paxIndex: 0.5 } });
    const after = await prisma.entry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(Number(after.paxIndexApplied)).toBe(before); // frozen — decoupled from the live CarClass
  });
});

describe("duplicate driver-in-class collapse (shared-car anomaly)", () => {
  // RMsolo publishes no MSR uid, so Driver identity is name-only. Real source
  // PDFs occasionally print the same driver twice in one class on a shared
  // car (observed on event SS7): car #76 with real times (won the class,
  // 37.903) and car #176 all-DNS for the same name. Both rows resolve to the
  // same (driverId, classId) and, without collapsing, trip the
  // one-entry-per-driver-per-class guard on every ingest of that event.
  const duplicateDriver: ParsedRmsoloEvent = {
    title: "Summer 2026#7",
    classCodes: ["SS"],
    entries: [
      {
        classCode: "SS", position: 1, trophy: true, carNumber: "76", altCarNumber: null,
        firstName: "Casey", lastName: "Twin", carDescription: "2020 Porsche Cayman", hometown: null,
        bestSeconds: 37.903,
        runs: [
          { seconds: 38.5, cones: 0, disposition: "CLEAN" },
          { seconds: 37.903, cones: 0, disposition: "CLEAN" },
        ],
      },
      {
        classCode: "SS", position: 2, trophy: false, carNumber: "176", altCarNumber: null,
        firstName: "Casey", lastName: "Twin", carDescription: null, hometown: null,
        bestSeconds: null,
        runs: [],
      },
    ],
  };

  it("keeps the row with runs and drops the all-DNS duplicate for the same driver and class", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ingestRmsoloEvent({ parsed: duplicateDriver, sha256: "dupe1", date: "2026-07-26" }, prisma);
    expect(result.status).toBe("ingested");

    const entries = await prisma.entry.findMany({
      where: { event: { slug: result.event.slug } },
      include: { runs: true },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.carNumber).toBe("76");
    expect(entries[0]!.runs).toHaveLength(2);

    // Warning must be readable without a DB lookup: class code and a driver
    // label, not just the numeric ids (PR #101 review finding).
    const collapseWarnings = warnSpy.mock.calls.filter(
      ([msg]) => typeof msg === "string" && msg.includes("collapsed"),
    );
    expect(collapseWarnings).toHaveLength(1);
    expect(collapseWarnings[0]![0]).toContain("SS");
    expect(collapseWarnings[0]![0]).toContain("Casey T.");
    warnSpy.mockRestore();
  });

  it("still rejects when both duplicate rows carry real runs (genuine anomaly)", async () => {
    const bothWithRuns = structuredClone(duplicateDriver);
    bothWithRuns.entries[1]!.bestSeconds = 40.0;
    bothWithRuns.entries[1]!.runs = [{ seconds: 40.0, cones: 0, disposition: "CLEAN" }];

    // Pin the pre-insert throw's own wording ("entries with runs"), not just
    // /data anomaly/. The pre-existing post-createMany guard (still present
    // further down in rmsolo-ingest.ts) also throws a "data anomaly" message
    // for any duplicate (driverId, classId), so a bare /data anomaly/ match
    // would pass even if the dedup block above never ran.
    await expect(
      ingestRmsoloEvent({ parsed: bothWithRuns, sha256: "dupe2", date: "2026-07-26" }, prisma),
    ).rejects.toThrow(/Multiple entries with runs for driver \d+ in class \d+ at event \d+ \(data anomaly\)/);
  });

  it("keeps the first row when all duplicate rows are all-DNS", async () => {
    const bothAllDns = structuredClone(duplicateDriver);
    bothAllDns.entries[0]!.bestSeconds = null;
    bothAllDns.entries[0]!.runs = [];
    // A best-bearing bystander entry, so reconcileTimes has something to
    // anchor an interpretation on (an event where every entry is all-DNS has
    // no printed Best at all to reconcile against, which is a different,
    // unrelated failure mode from the one under test here).
    bothAllDns.entries.push({
      classCode: "SS", position: 3, trophy: false, carNumber: "9", altCarNumber: null,
      firstName: "Jamie", lastName: "Solo", carDescription: null, hometown: null,
      bestSeconds: 30.0,
      runs: [{ seconds: 30.0, cones: 0, disposition: "CLEAN" }],
    });

    const result = await ingestRmsoloEvent({ parsed: bothAllDns, sha256: "dupe3", date: "2026-07-26" }, prisma);
    expect(result.status).toBe("ingested");

    const allEntries = await prisma.entry.findMany({ where: { event: { slug: result.event.slug } } });
    expect(allEntries).toHaveLength(2); // collapsed duplicate (Casey Twin) + bystander (Jamie Solo)

    const duplicateEntries = await prisma.entry.findMany({
      where: { event: { slug: result.event.slug }, carNumber: { in: ["76", "176"] } },
      include: { runs: true },
    });
    expect(duplicateEntries).toHaveLength(1);
    expect(duplicateEntries[0]!.carNumber).toBe("76"); // first row wins, order preserved
    expect(duplicateEntries[0]!.runs).toHaveLength(0);
  });

  it("labels a collapsed anonymous duplicate group with its car-number identity, not a redacted name", async () => {
    // Two blank-name rows sharing a car number resolve to the same synthetic
    // identity ("Unknown", "#176"), same as the named-duplicate case above,
    // and can hit the same shared-car printing anomaly.
    const duplicateAnonymousDriver: ParsedRmsoloEvent = {
      title: "Summer 2026#7",
      classCodes: ["SS"],
      entries: [
        {
          classCode: "SS", position: 1, trophy: true, carNumber: "176", altCarNumber: null,
          firstName: "", lastName: "", carDescription: "2020 Porsche Cayman", hometown: null,
          bestSeconds: 37.903,
          runs: [
            { seconds: 38.5, cones: 0, disposition: "CLEAN" },
            { seconds: 37.903, cones: 0, disposition: "CLEAN" },
          ],
        },
        {
          classCode: "SS", position: 2, trophy: false, carNumber: "176", altCarNumber: null,
          firstName: "", lastName: "", carDescription: null, hometown: null,
          bestSeconds: null,
          runs: [],
        },
      ],
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ingestRmsoloEvent(
      { parsed: duplicateAnonymousDriver, sha256: "dupe4", date: "2026-07-26" },
      prisma,
    );
    expect(result.status).toBe("ingested");

    const entries = await prisma.entry.findMany({
      where: { event: { slug: result.event.slug } },
      include: { runs: true },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.runs).toHaveLength(2);

    const collapseWarnings = warnSpy.mock.calls.filter(
      ([msg]) => typeof msg === "string" && msg.includes("collapsed"),
    );
    expect(collapseWarnings).toHaveLength(1);
    expect(collapseWarnings[0]![0]).toContain("SS");
    expect(collapseWarnings[0]![0]).toContain("Unknown #176"); // car number is the identity, not redacted
    warnSpy.mockRestore();
  });
});

describe("run-group class from the event's Index PDF", () => {
  // A 2024-style X section: the printed Best is indexed at the 2024 SST
  // factor (0.836), which the 2026 table also gives to AST. Guessing from the
  // factor alone picks AST; the Index PDF prints the real class, "X/SST".
  const xEntry = (carNumber: string, firstName: string, lastName: string, raw: number, factor: number): ParsedEntry => ({
    classCode: "X", position: 1, trophy: false, carNumber, altCarNumber: null,
    firstName, lastName, carDescription: null, hometown: null,
    bestSeconds: Number((raw * factor).toFixed(3)),
    runs: [
      { seconds: raw, cones: 0, disposition: "CLEAN" },
      { seconds: raw + 1, cones: 0, disposition: "CLEAN" },
    ],
  });
  const event: ParsedRmsoloEvent = {
    title: "2024 RMSolo#2",
    classCodes: ["AS", "X"],
    entries: [
      // Plain-class rows print raw Bests; reconcileTimes needs them to be the majority.
      ...["11", "12", "13", "14"].map((carNumber, i): ParsedEntry => ({
        classCode: "AS", position: i + 1, trophy: false, carNumber, altCarNumber: null,
        firstName: "Plain", lastName: `Driver${carNumber}`, carDescription: null, hometown: null,
        bestSeconds: 44 + i,
        runs: [{ seconds: 44 + i, cones: 0, disposition: "CLEAN" }],
      })),
      xEntry("82", "Riley", "Placeholder", 45.806, 0.836), // Index: X/SST (in the ruleset table)
      xEntry("36", "Avery", "Fixture", 46.9, 0.819), // Index: X/STX (missing from the ruleset table)
      xEntry("198", "Dana", "Missing", 40.024, 0.836), // not in the Index rows → factor guess
    ],
  };
  const indexRows: RmsoloIndexRow[] = [
    { name: "riley placeholder", carNumber: "82", classCode: "X/SST", group: "X", baseClass: "SST", factor: 0.836 },
    { name: "avery fixture", carNumber: "36", classCode: "X/STX", group: "X", baseClass: "STX", factor: 0.819 },
  ];
  const slug = "2024-04-28-2024-rmsolo-2";
  const entryFor = (carNumber: string) =>
    prisma.entry.findFirstOrThrow({
      where: { carNumber, event: { slug } },
      include: { class: true, paxClass: true },
    });

  beforeAll(async () => {
    await ingestRmsoloEvent({ parsed: event, sha256: "indexclass1", date: "2024-04-28", indexRows }, prisma);
  });

  it("takes the class printed in the Index PDF instead of guessing from the factor", async () => {
    const entry = await entryFor("82");
    expect(entry.class.code).toBe("X");
    expect(entry.paxClass.code).toBe("SST");
    expect(Number(entry.paxIndexApplied)).toBeCloseTo(0.838, 6); // the ruleset's SST factor still governs
  });

  it("uses the Index PDF's printed factor when the ruleset has no factor for that class", async () => {
    const entry = await entryFor("36");
    expect(entry.paxClass.code).toBe("STX");
    expect(Number(entry.paxIndexApplied)).toBeCloseTo(0.819, 6);
    expect(Number(entry.paxClass.paxIndex)).toBeCloseTo(0.819, 6);
  });

  it("falls back to the factor guess for an entry the Index PDF doesn't list", async () => {
    const entry = await entryFor("198");
    expect(entry.paxClass.code).toBe("AST");
  });
});

describe("Index PDF rows that print only a run-group code", () => {
  // Pronto-era Index PDFs can print a bare "X" in the class column. Those rows
  // say nothing about which class a factor belongs to, so their factors must not
  // back the "X" code itself: an X entry that neither the Index PDF nor the
  // factor guess resolves keeps the bare-heading fallback (1.0), never some
  // other driver's factor.
  const event: ParsedRmsoloEvent = {
    title: "2019 RMSolo#4",
    classCodes: ["AS", "X"],
    entries: [
      ...["21", "22", "23", "24"].map((carNumber, i): ParsedEntry => ({
        classCode: "AS", position: i + 1, trophy: false, carNumber, altCarNumber: null,
        firstName: "Plain", lastName: `Racer${carNumber}`, carDescription: null, hometown: null,
        bestSeconds: 44 + i,
        runs: [{ seconds: 44 + i, cones: 0, disposition: "CLEAN" }],
      })),
      {
        // Printed Best / raw = 0.5: no class in the table is anywhere near it,
        // so the factor guess fails too.
        classCode: "X", position: 1, trophy: false, carNumber: "7", altCarNumber: null,
        firstName: "Pat", lastName: "Unresolved", carDescription: null, hometown: null,
        bestSeconds: 25,
        runs: [{ seconds: 50, cones: 0, disposition: "CLEAN" }],
      },
    ],
  };
  const indexRows: RmsoloIndexRow[] = [
    { name: "pat unresolved", carNumber: "7", classCode: "X", group: null, baseClass: "X", factor: 0.85 },
    { name: "other driver", carNumber: "8", classCode: "X", group: null, baseClass: "X", factor: 0.85 },
  ];

  it("keeps the 1.0 fallback for an unresolved run-group entry", async () => {
    await ingestRmsoloEvent({ parsed: event, sha256: "barex1", date: "2019-06-02", indexRows }, prisma);
    const entry = await prisma.entry.findFirstOrThrow({
      where: { carNumber: "7", event: { slug: "2019-06-02-2019-rmsolo-4" } },
      include: { paxClass: true },
    });
    expect(entry.paxClass.code).toBe("X");
    expect(Number(entry.paxIndexApplied)).toBe(1);
  });
});

describe("Index PDF unavailable on a later scrape", () => {
  // The first scrape ingested Full + Index (run-group classes taken from the
  // Index PDF). On a later scrape the Index download fails, so the source hash
  // falls back to the Full PDF alone and no longer matches. Re-ingesting then
  // would replace the corrected classes with guesses; the existing event must
  // be kept as it is until a scrape gets the Index PDF again.
  const xEntry: ParsedEntry = {
    classCode: "X", position: 1, trophy: false, carNumber: "82", altCarNumber: null,
    firstName: "Riley", lastName: "Keepme", carDescription: null, hometown: null,
    bestSeconds: Number((45.806 * 0.836).toFixed(3)),
    runs: [{ seconds: 45.806, cones: 0, disposition: "CLEAN" }],
  };
  const plain = ["31", "32", "33", "34"].map((carNumber, i): ParsedEntry => ({
    classCode: "AS", position: i + 1, trophy: false, carNumber, altCarNumber: null,
    firstName: "Plain", lastName: `Keeper${carNumber}`, carDescription: null, hometown: null,
    bestSeconds: 44 + i,
    runs: [{ seconds: 44 + i, cones: 0, disposition: "CLEAN" }],
  }));
  const indexRows: RmsoloIndexRow[] = [
    { name: "riley keepme", carNumber: "82", classCode: "X/SST", group: "X", baseClass: "SST", factor: 0.836 },
  ];
  const paxCodeOf = async (slug: string) =>
    (
      await prisma.entry.findFirstOrThrow({
        where: { carNumber: "82", event: { slug } },
        include: { paxClass: true },
      })
    ).paxClass.code;

  it("keeps an event already ingested with its Index PDF", async () => {
    const event: ParsedRmsoloEvent = { title: "2024 RMSolo#5", classCodes: ["AS", "X"], entries: [...plain, xEntry] };
    const slug = "2024-06-09-2024-rmsolo-5";
    await ingestRmsoloEvent({ parsed: event, sha256: "full+index", date: "2024-06-09", indexRows }, prisma);
    expect(await paxCodeOf(slug)).toBe("SST");

    const again = await ingestRmsoloEvent(
      { parsed: event, sha256: "full-only", date: "2024-06-09", indexPdfUnavailable: true },
      prisma,
    );
    expect(again.status).toBe("unchanged");
    expect(again.sourceSha256).toBe("full+index");
    expect(await paxCodeOf(slug)).toBe("SST"); // not the factor guess (AST)
    const stored = await prisma.event.findFirstOrThrow({ where: { slug } });
    expect(stored.sourceSha256).toBe("full+index"); // so the next scrape with the Index PDF still matches
  });

  it("still imports an event seen for the first time, with guessed classes", async () => {
    const event: ParsedRmsoloEvent = { title: "2024 RMSolo#6", classCodes: ["AS", "X"], entries: [...plain, xEntry] };
    const result = await ingestRmsoloEvent(
      { parsed: event, sha256: "first-full-only", date: "2024-06-23", indexPdfUnavailable: true },
      prisma,
    );
    expect(result.status).toBe("ingested");
    expect(await paxCodeOf("2024-06-23-2024-rmsolo-6")).toBe("AST");
  });
});
