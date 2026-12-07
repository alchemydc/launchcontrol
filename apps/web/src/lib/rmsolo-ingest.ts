import { PrismaClient, RunDisposition } from "@/generated/prisma/client";
import { prisma as defaultClient } from "@/lib/prisma";
import {
  buildEventSlug,
  computeIdentityHash,
  computeNameOnlyHash,
  redactLastName,
  type IngestSummary,
} from "@/lib/ingest";
import { resolveOrCreateSeason, resolveSeasonBySlug } from "@/lib/season-resolve";
import { nearestPaxClass, parseSeasonPaxTable, resolveRulesetPaxIndex } from "@/lib/rmsolo-pax";
import { reconcileTimes, type ParsedEntry, type ParsedRmsoloEvent, type ParsedRun } from "@/lib/rmsolo-parse";
import { indexClassKey, type RmsoloIndexRow } from "@/lib/rmsolo-index-pdf";

const CONE_SECONDS = 2.0;
const EPS = 0.0005;

// The deployment's default league when no --league / leagueSlug is given —
// same env var and fallback as ingest.ts's DEFAULT_LEAGUE_SLUG (PR 1's single
// tenant-selecting knob), duplicated here rather than imported so this module
// has no import-time dependency on ingest.ts beyond its named helpers.
const DEFAULT_LEAGUE_SLUG = process.env.DEFAULT_LEAGUE_SLUG?.trim() || "pca-rmr";

export type RmsoloIngestInput = {
  parsed: ParsedRmsoloEvent;
  sha256: string;
  /** Event date from the results index page (the PDF itself has no date). */
  date: string; // YYYY-MM-DD
  /** Optional display-name override; defaults to a normalized parsed.title ("Summer 2026#1" → "Summer 2026 #1"). */
  name?: string;
  /** Target league slug. Defaults to DEFAULT_LEAGUE_SLUG (single-league behavior, unchanged). */
  leagueSlug?: string;
  /**
   * Explicit target season (slug, unique per league). Required when the
   * league has more than one ACTIVE season for the event's year —
   * resolveOrCreateSeason refuses to guess between them (PR #99 review).
   */
  seasonSlug?: string;
  /**
   * Rows from the same event's Index PDF (parseRmsoloIndexText). When given,
   * run-group entries take their paxClass from the class printed there, and a
   * class the ruleset table doesn't list takes the factor printed there.
   * Optional: without it, run-group classes are guessed from the factor.
   */
  indexRows?: RmsoloIndexRow[];
  /**
   * The event lists an Index PDF that couldn't be fetched this time. A
   * first-time import still goes ahead with guessed run-group classes, but an
   * event already stored is left as it is: its hash covered the Index PDF, so
   * a Full-only hash never matches, and re-ingesting would replace the classes
   * the Index PDF supplied with guesses. The next scrape that gets the Index
   * PDF compares hashes as usual.
   */
  indexPdfUnavailable?: boolean;
};

// Run-group section headings (M/N/S/P/X) are single letters; real classes are >=2 chars.
const isRunGroupCode = (code: string): boolean => /^[A-Z]$/.test(code);

function toDisposition(raw: ParsedRun["disposition"]): RunDisposition {
  switch (raw) {
    case "CLEAN":
      return RunDisposition.CLEAN;
    case "DNF":
      return RunDisposition.DNF;
    default:
      throw new Error(`[rmsolo-ingest] unrecognized run disposition: ${JSON.stringify(raw)}`);
  }
}

// True when the source printed no driver name at all for this entry (see the
// blank co-drive placeholder note below).
function isAnonymousEntry(e: Pick<ParsedEntry, "firstName" | "lastName">): boolean {
  return e.firstName.trim() === "" && e.lastName.trim() === "";
}

// Real RMsolo Full PDFs contain genuine "blank co-drive placeholder" rows —
// entries with a car number and a full run set but NO name, car description,
// or hometown printed at all (confirmed byte-for-byte against source PDFs,
// not a tokenizer artifact). They are real results and must ingest — official
// leaderboards include them — so each is given a synthetic, car-number-keyed
// identity ("Unknown", "#<carNumber>") before hashing/storage, rather than
// being dropped or (as they were before this) all colliding onto one shared
// "blank name" driver identity, which broke the (driverId, classId)
// uniqueness invariant whenever two blank entries landed in the same class.
// Cross-event linkage of anonymous drivers by car number is a best-effort
// assumption (a number can be reassigned to a different anonymous entrant
// across seasons) — acceptable since there is no other identifying data.
function identityNameFor(e: Pick<ParsedEntry, "firstName" | "lastName" | "carNumber">): {
  firstName: string;
  lastName: string;
} {
  if (isAnonymousEntry(e)) {
    return { firstName: "Unknown", lastName: `#${e.carNumber}` };
  }
  return { firstName: e.firstName, lastName: e.lastName };
}

// Human-readable driver label for log lines, e.g. "Jane S." or "Unknown #176".
// Applies the same redaction the stored Driver row gets (lastInitial, below):
// an anonymous row's car-number identity is shown in full since it IS the
// identity, but a named row's last name is redacted so a log line is never
// more identifying than the database.
function driverLabelFor(e: Pick<ParsedEntry, "firstName" | "lastName" | "carNumber">): string {
  const anonymous = isAnonymousEntry(e);
  const { firstName, lastName } = identityNameFor(e);
  return anonymous ? `${firstName} ${lastName}` : `${firstName} ${redactLastName(lastName)}`;
}

export async function ingestRmsoloEvent(
  input: RmsoloIngestInput,
  client: PrismaClient = defaultClient,
): Promise<IngestSummary> {
  const { parsed, sha256, date } = input;
  const leagueSlug = input.leagueSlug?.trim() || DEFAULT_LEAGUE_SLUG;
  const { interpretation, unreconciled } = reconcileTimes(parsed);
  const unreconciledSet = new Set(unreconciled);
  const anonymousCount = parsed.entries.filter(isAnonymousEntry).length;
  if (anonymousCount > 0) {
    console.warn(
      `[rmsolo-ingest] ${anonymousCount} entr${anonymousCount === 1 ? "y" : "ies"} printed no driver name — ingested as "Unknown #<carNumber>"`,
    );
  }
  if (unreconciled.length > 0) {
    // One summary line per event, not per entry — real "run-group" headings
    // (M/N/S/P/X; see rmsolo-pax.ts) can carry many PAX-indexed entries and we
    // don't want to flood logs with one warning each.
    // Redacted like the DB rows (lastInitial only): logs persist in
    // production, and the DB never stores the full surname either — the log
    // must not be the one place it escapes. The anonymous "#<carNumber>"
    // placeholder is not a surname and stays verbatim.
    const listed = unreconciled
      .map((e) => {
        const { firstName, lastName } = identityNameFor(e);
        const displayLast = lastName.startsWith("#") ? lastName : redactLastName(lastName);
        return `${e.classCode}/${firstName} ${displayLast}`;
      })
      .join(", ");
    console.warn(
      `[rmsolo-ingest] ${unreconciled.length} entr${unreconciled.length === 1 ? "y" : "ies"} could not reconcile printed Best against ${interpretation} run times (bestCommittedRunNumber left null): ${listed}`,
    );
  }
  const name = input.name ?? parsed.title.replace(/#/, " #").replace(/\s+/g, " ").trim();
  const slug = buildEventSlug(date, name);
  const eventDate = new Date(`${date}T00:00:00.000Z`);

  // rawSeconds: what we persist as rawTimeMs (truly raw, pre-penalty).
  const rawSeconds = (r: ParsedRun): number =>
    interpretation === "raw" ? r.seconds : r.seconds - r.cones * CONE_SECONDS;
  // penalizedTotal: what the printed "Best" column represents — used to locate
  // bestCommittedRunNumber regardless of which interpretation the source used.
  const penalizedTotal = (r: ParsedRun): number => rawSeconds(r) + r.cones * CONE_SECONDS;

  // Run-group sections (M/N/S/P/X) print a PAX-indexed Best but never the
  // driver's underlying class; the entered class stays the run group (mirroring
  // the .axdb class/paxmult split this schema was built for) and the real class
  // becomes the entry's paxClass. Two sources, in order:
  //
  // 1. The event's Index PDF, which prints the class outright ("X/SST"),
  //    matched by name + car number. Always right, for every season.
  // 2. Otherwise, a guess: the applied factor is recoverable as
  //    printedBest / bestPenalizedRaw, and nearestPaxClass maps it to the
  //    closest class in the built-in RMSOLO_PAX_2026 table. This is wrong
  //    whenever a past season's factor matches a different 2026 class (2024
  //    SST at 0.836 reads as AST), which is why the Index PDF wins.
  //
  // Entries neither source resolves keep paxClass = entered class (factor 1.0
  // fallback). The ruleset's paxTable doesn't affect WHICH class an entry maps
  // to, only the numeric factor stored for that class (below).
  const indexRowByKey = new Map<string, RmsoloIndexRow>();
  for (const row of input.indexRows ?? []) {
    const key = `${row.name}|${row.carNumber}`;
    if (!indexRowByKey.has(key)) indexRowByKey.set(key, row);
  }
  const derivedPaxCodeByEntry = new Map<ParsedEntry, string>();
  const unmatchedRunGroup: ParsedEntry[] = [];
  for (const e of parsed.entries) {
    // Real classes never need deriving. Without this gate, any unreconciled
    // normal-class entry (e.g. a printing glitch) whose best/raw ratio lands
    // near a table factor would silently get a mislabeled paxClass — notably
    // AM (1.000) for near-1.0 ratios.
    if (!isRunGroupCode(e.classCode)) continue;
    const row = indexRowByKey.get(indexClassKey(e.firstName, e.lastName, e.carNumber));
    if (row && !isRunGroupCode(row.baseClass)) {
      derivedPaxCodeByEntry.set(e, row.baseClass);
      continue;
    }
    if (input.indexRows) unmatchedRunGroup.push(e);
    if (!unreconciledSet.has(e)) continue;
    if (e.bestSeconds == null) continue;
    const clean = e.runs.filter((r) => r.disposition === "CLEAN");
    if (clean.length === 0) continue;
    const minPenal = Math.min(...clean.map(penalizedTotal));
    const match = nearestPaxClass(e.bestSeconds / minPenal);
    if (match) derivedPaxCodeByEntry.set(e, match.code);
  }
  if (unmatchedRunGroup.length > 0) {
    console.warn(
      `[rmsolo-ingest] ${unmatchedRunGroup.length} run-group entr${unmatchedRunGroup.length === 1 ? "y" : "ies"} not found in the Index PDF — class guessed from the factor: ` +
        unmatchedRunGroup.map((e) => `${e.classCode}/${driverLabelFor(e)} #${e.carNumber}`).join(", "),
    );
  }

  // The factor each class was actually run at, per the Index PDF (most common
  // printed value per base class). Backs classes the ruleset table doesn't
  // list — mostly past seasons' classes (STX, STU, XP, ...) that a 2026 table
  // never carried, which would otherwise score at 1.0.
  const indexFactorCounts = new Map<string, Map<number, number>>();
  for (const row of input.indexRows ?? []) {
    // A row that prints only a run-group code (Pronto-era "X") doesn't say
    // which class its factor belongs to; pooling those under "X" would hand an
    // unresolved X entry some other driver's factor instead of the 1.0 fallback.
    if (isRunGroupCode(row.baseClass)) continue;
    const counts = indexFactorCounts.get(row.baseClass) ?? new Map<number, number>();
    counts.set(row.factor, (counts.get(row.factor) ?? 0) + 1);
    indexFactorCounts.set(row.baseClass, counts);
  }
  const indexFactorByClass = new Map<string, number>();
  for (const [code, counts] of indexFactorCounts) {
    const [factor] = [...counts.entries()].reduce((a, b) => (b[1] > a[1] ? b : a));
    indexFactorByClass.set(code, factor);
  }

  return await client.$transaction(async (tx) => {
    const league = await tx.league.findUnique({ where: { slug: leagueSlug } });
    if (!league) {
      throw new Error(
        `[rmsolo-ingest] league '${leagueSlug}' not found — check --league, or run 'prisma migrate deploy' ` +
          `to seed the default league (or 'pnpm --filter web league:create' for a new one).`,
      );
    }
    const eventYear = eventDate.getUTCFullYear();
    const seasonSlug = input.seasonSlug?.trim();
    let season;
    if (seasonSlug) {
      season = await resolveSeasonBySlug(tx, league.id, seasonSlug);
      if (!season) {
        throw new Error(
          `[rmsolo-ingest] league '${leagueSlug}' has no season with slug '${seasonSlug}' — check --season.`,
        );
      }
    } else {
      season = await resolveOrCreateSeason(tx, league, eventYear);
    }
    const seasonId = season.id;
    // Factors come from the season's ruleset paxTable (Task R2 — a COMPLETE
    // table, no built-in fallback; unlisted codes resolve to 1.0 with a
    // one-shot warning in resolveRulesetPaxIndex). Lenient parse: a
    // malformed stored table must not crash an ingest.
    const ruleset = await tx.scoringSystem.findUniqueOrThrow({ where: { id: season.rulesetId } });
    const rulesetPaxTable = parseSeasonPaxTable(ruleset.paxTable);
    // Ruleset first (it owns the factors); then what the Index PDF printed for
    // a class the ruleset doesn't list; then resolveRulesetPaxIndex's 1.0.
    const factorFor = (code: string): number => {
      if (Object.hasOwn(rulesetPaxTable, code)) return rulesetPaxTable[code]!;
      return indexFactorByClass.get(code) ?? resolveRulesetPaxIndex(code, rulesetPaxTable);
    };

    const existing = await tx.event.findUnique({ where: { seasonId_slug: { seasonId, slug } } });

    const keepForMissingIndex =
      existing != null && existing.sourceSha256 !== sha256 && input.indexPdfUnavailable === true;
    if (keepForMissingIndex) {
      console.warn(
        `[rmsolo-ingest] ${existing.slug}: Index PDF unavailable, keeping the stored event ` +
          `(it will be re-checked when the Index PDF can be fetched)`,
      );
    }
    if (existing && (existing.sourceSha256 === sha256 || keepForMissingIndex)) {
      const entries = await tx.entry.count({ where: { eventId: existing.id } });
      const runs = await tx.run.count({ where: { entry: { eventId: existing.id } } });
      const distinctDrivers = await tx.entry.findMany({
        where: { eventId: existing.id },
        distinct: ["driverId"],
        select: { driverId: true },
      });
      return {
        status: "unchanged",
        event: { id: existing.id, slug: existing.slug, name: existing.name },
        counts: {
          classes: parsed.classCodes.length,
          drivers: distinctDrivers.length,
          entries,
          runs,
        },
        sourceSha256: existing.sourceSha256 ?? sha256,
      };
    }

    const event = existing
      ? await tx.event.update({
          where: { id: existing.id },
          data: { sourceSha256: sha256, name, date: eventDate },
        })
      : await tx.event.create({
          data: { seasonId, slug, name, date: eventDate, sourceSha256: sha256 },
        });

    if (existing) {
      await tx.entry.deleteMany({ where: { eventId: event.id } });
    }

    // CarClass: league-scoped (findMany existing, createMany new, update only
    // paxIndex-changed rows, findMany to map IDs). Includes classes referenced
    // only as a derived paxClass (see derivedPaxCodeByEntry).
    const classCodes = Array.from(
      new Set([...parsed.classCodes, ...derivedPaxCodeByEntry.values()]),
    );
    const existingClasses = await tx.carClass.findMany({
      where: { leagueId: league.id, code: { in: classCodes } },
    });
    const existingClassByCode = new Map(existingClasses.map((c) => [c.code, c]));

    const newClassData = classCodes
      .filter((code) => !existingClassByCode.has(code))
      .map((code) => ({ leagueId: league.id, code, paxIndex: factorFor(code) }));
    if (newClassData.length > 0) {
      await tx.carClass.createMany({ data: newClassData });
    }
    for (const code of classCodes) {
      const cur = existingClassByCode.get(code);
      const pax = factorFor(code);
      if (cur && Number(cur.paxIndex) !== pax) {
        await tx.carClass.update({ where: { id: cur.id }, data: { paxIndex: pax } });
      }
    }
    const allClasses = await tx.carClass.findMany({
      where: { leagueId: league.id, code: { in: classCodes } },
    });
    const classIdByCode = new Map(allClasses.map((c) => [c.code, c.id]));

    // Driver: PCA PII posture applies to every source (project decision,
    // 2026-07-22) — the full lastName is HASHED for identity but never
    // stored; only the redacted lastInitial persists. Anonymous entries are
    // the one exception to the "single letter + period" initial format:
    // they store their car-number label ("#33") so they render as
    // "Unknown #33". Drivers are NOT league-scoped (a human can drive in
    // multiple leagues; see driver-history's cross-league aggregation,
    // Task 6) — same as ingestAxdb.
    //
    // Every RMsolo identity is blank-member, because the PDF never prints a
    // member number. That is not the same as being name-keyed in the database:
    // since drivers are shared across leagues, the .axdb/MSR path attaches a
    // memberNum to the same human's row and recomputes identityHash to the
    // member-inclusive value. From then on a blank-member identityHash can never
    // match that person again, and this ingest mints a second Driver row that
    // splits their history. So the blank-member half of ingestAxdb's nameOnlyHash
    // self-healing applies here too (see its driver-resolution block): on an
    // identityHash miss, merge into the single populated Driver sharing the
    // full-name key. The "exactly one candidate" guard is load-bearing, since two
    // different people genuinely can share a name; 0 or 2+ candidates leaves the
    // status quo, a new separate blank-member row.
    type DriverIdentity = {
      identityHash: string;
      firstName: string;
      lastInitial: string;
      nameOnlyHash: string;
    };
    const identityByEntry = new Map<ParsedEntry, string>();
    const uniqueDriverIdentities = new Map<string, DriverIdentity>();
    for (const e of parsed.entries) {
      const anonymous = isAnonymousEntry(e);
      const { firstName, lastName } = identityNameFor(e);
      const identityHash = computeIdentityHash(null, firstName, lastName);
      identityByEntry.set(e, identityHash);
      // Last write wins on duplicate identityHash within one source.
      uniqueDriverIdentities.set(identityHash, {
        identityHash,
        firstName,
        lastInitial: anonymous ? lastName : redactLastName(lastName),
        nameOnlyHash: computeNameOnlyHash(firstName, lastName),
      });
    }

    const driverIdByIdentity = new Map<string, number>();
    if (uniqueDriverIdentities.size > 0) {
      const identityHashes = Array.from(uniqueDriverIdentities.keys());
      const nameOnlyHashes = Array.from(
        new Set(Array.from(uniqueDriverIdentities.values(), (info) => info.nameOnlyHash)),
      );
      // Sequential on purpose: parallel queries on an interactive-transaction client
      // share one connection and can abort the transaction (Prisma guidance).
      const existingByIdentityHash = await tx.driver.findMany({
        where: { identityHash: { in: identityHashes } },
      });
      const existingByNameOnlyHash = await tx.driver.findMany({
        where: { nameOnlyHash: { in: nameOnlyHashes } },
      });
      const existingByHash = new Map(existingByIdentityHash.map((d) => [d.identityHash, d]));

      const identityMisses: DriverIdentity[] = [];
      for (const [hash, info] of uniqueDriverIdentities) {
        const cur = existingByHash.get(hash);
        if (!cur) {
          identityMisses.push(info);
          continue;
        }
        if (
          cur.firstName !== info.firstName ||
          cur.lastInitial !== info.lastInitial ||
          cur.nameOnlyHash !== info.nameOnlyHash
        ) {
          await tx.driver.update({
            where: { id: cur.id },
            data: {
              firstName: info.firstName,
              lastInitial: info.lastInitial,
              nameOnlyHash: info.nameOnlyHash,
            },
          });
        }
        driverIdByIdentity.set(hash, cur.id);
      }

      // identityHash miss: adopt the one populated Driver sharing this identity's
      // full-name key, else create a fresh blank-member row.
      //
      // Only DB rows are candidates here. Unlike ingestAxdb, this path needs no
      // in-file ambiguity guard, because it has no in-file ambiguity to guard
      // against: uniqueDriverIdentities is keyed by identityHash, and with a null
      // memberNum that hash is a pure function of the same normalized (firstName,
      // lastName) nameOnlyHash is built from. Two same-named entrants therefore
      // collapse into ONE map entry above, so no two entries reaching this loop can
      // share a nameOnlyHash. (ingestAxdb's single .axdb genuinely can hold two
      // rows sharing a name, one blank and one populated, which is what its in-file
      // guard is for.) A pre-existing blank DB row sharing the name is likewise not
      // a concern: it carries this exact identityHash, so it hits above and never
      // reaches the fallback. Same for the synthetic "Unknown #<car>" identities,
      // which no member row can carry, so they always fall through to a create.
      const createData: DriverIdentity[] = [];
      for (const info of identityMisses) {
        const memberTwins = existingByNameOnlyHash.filter(
          (d) => d.memberNum != null && d.nameOnlyHash === info.nameOnlyHash,
        );
        const twin = memberTwins.length === 1 ? memberTwins[0] : undefined;
        if (twin) {
          // Nothing on the member row is rewritten. It is the better-identified of
          // the two, its nameOnlyHash already equals this one by definition, and its
          // name fields came from a source that knew the member.
          driverIdByIdentity.set(info.identityHash, twin.id);
        } else {
          createData.push(info);
        }
      }
      if (createData.length > 0) {
        await tx.driver.createMany({
          data: createData.map((info) => ({ ...info, memberNum: null })),
        });
        const created = await tx.driver.findMany({
          where: { identityHash: { in: createData.map((i) => i.identityHash) } },
        });
        for (const d of created) driverIdByIdentity.set(d.identityHash, d.id);
      }
    }

    // Entry: bulk createMany, then findMany to map back by (driverId, classId).
    // The same driver name can appear in two classes (multi-class entries) — the
    // composite (driverId, classId) key handles this correctly.
    const entriesData = parsed.entries.map((e) => {
      const classId = classIdByCode.get(e.classCode);
      if (classId == null) throw new Error(`Entry references unknown class code '${e.classCode}'`);
      const paxCode = derivedPaxCodeByEntry.get(e) ?? e.classCode;
      const paxClassId = classIdByCode.get(paxCode);
      if (paxClassId == null) throw new Error(`Entry references unknown pax class code '${paxCode}'`);
      // Snapshot the factor in force at ingest. factorFor(paxCode)
      // is exactly what set CarClass.paxIndex for paxCode's class above, so
      // Entry.paxClass.paxIndex === Entry.paxIndexApplied now — they diverge
      // only if the CarClass is later edited. Covers both paths: the derived
      // run-group class (paxCode from the Index PDF or nearestPaxClass) and the fallback where
      // paxCode = entered class (no match → the class's own factor, 1.0 for a
      // bare run-group heading).
      const paxIndexApplied = factorFor(paxCode);
      const identityHash = identityByEntry.get(e)!;
      const driverId = driverIdByIdentity.get(identityHash);
      if (driverId == null) throw new Error(`Missing driver mapping for identity hash '${identityHash.slice(0, 12)}…'`);

      // Unreconciled entries (e.g. a PAX-indexed run-group Best — see
      // reconcileTimes) leave bestCommittedRunNumber null; downstream best-time
      // logic already falls back to min over CLEAN runs of (rawTimeMs +
      // cones*penalty), which is correct here since the stored run times
      // themselves remain raw regardless of what the source printed as Best.
      const bestCommittedRunNumber =
        e.bestSeconds == null || unreconciledSet.has(e)
          ? null
          : (() => {
              const idx = e.runs.findIndex(
                (r) => r.disposition === "CLEAN" && Math.abs(penalizedTotal(r) - e.bestSeconds!) < EPS,
              );
              return idx >= 0 ? idx + 1 : null;
            })();

      return {
        eventId: event.id,
        driverId,
        classId,
        paxClassId,
        paxIndexApplied,
        carNumber: e.carNumber,
        carDescription: e.carDescription,
        bestCommittedRunNumber,
        _entry: e,
      };
    });

    // Dedup entriesData before createMany, keyed on driverId:classId. RMsolo
    // has no MSR uid, so Driver identity is name-only, and real source PDFs
    // occasionally print the same driver twice in one class on a shared car
    // (observed on event SS7): one row with real runs, one all-DNS. Both
    // resolve to the same (driverId, classId) key here. Runs are the tell for
    // which row is real: an all-DNS row has runs.length === 0 (DNS slots are
    // never emitted by rmsolo-parse.ts). Two or more rows in a group both
    // carrying runs is a genuine data anomaly and still throws below.
    const entryGroups = new Map<string, typeof entriesData>();
    for (const e of entriesData) {
      const key = `${e.driverId}:${e.classId}`;
      const group = entryGroups.get(key);
      if (group) group.push(e);
      else entryGroups.set(key, [e]);
    }
    const dedupedEntriesData: typeof entriesData = [];
    for (const group of entryGroups.values()) {
      if (group.length === 1) {
        dedupedEntriesData.push(group[0]!);
        continue;
      }
      const withRuns = group.filter((e) => e._entry.runs.length > 0);
      if (withRuns.length > 1) {
        const first = group[0]!;
        throw new Error(
          `Multiple entries with runs for driver ${first.driverId} in class ${first.classId} at event ${event.id} (data anomaly)`,
        );
      }
      // Exactly one row has runs: keep it. Zero rows have runs (all-DNS
      // duplicates carrying no results): keep the first, order preserved.
      const keep = withRuns[0] ?? group[0]!;
      const droppedCount = group.length - 1;
      console.warn(
        `[rmsolo-ingest] collapsed ${group.length} entries for driver ${keep.driverId} (${driverLabelFor(keep._entry)}) ` +
          `in class ${keep.classId} (${keep._entry.classCode}) at event ${event.id} (${event.slug}) into one ` +
          `(kept car ${keep.carNumber}, dropped ${droppedCount} with zero runs)`,
      );
      dedupedEntriesData.push(keep);
    }

    if (dedupedEntriesData.length > 0) {
      await tx.entry.createMany({
        data: dedupedEntriesData.map((e) => ({
          eventId: e.eventId,
          driverId: e.driverId,
          classId: e.classId,
          paxClassId: e.paxClassId,
          paxIndexApplied: e.paxIndexApplied,
          carNumber: e.carNumber,
          carDescription: e.carDescription,
          bestCommittedRunNumber: e.bestCommittedRunNumber,
        })),
      });
    }

    const newEntries = await tx.entry.findMany({ where: { eventId: event.id } });
    const entryIdByDriverAndClass = new Map<string, number>();
    for (const e of newEntries) {
      const key = `${e.driverId}:${e.classId}`;
      if (entryIdByDriverAndClass.has(key)) {
        throw new Error(
          `Multiple entries for driver ${e.driverId} in class ${e.classId} at event ${event.id} — data anomaly`,
        );
      }
      entryIdByDriverAndClass.set(key, e.id);
    }

    // Run: flatten per-entry parsed runs into one array, then a single createMany.
    const runsData: Array<{
      entryId: number;
      runNumber: number;
      rawTimeMs: number | null;
      cones: number;
      disposition: RunDisposition;
    }> = [];
    for (const { driverId, classId, _entry } of dedupedEntriesData) {
      const entryId = entryIdByDriverAndClass.get(`${driverId}:${classId}`);
      if (entryId == null) throw new Error(`Missing entry for driver ${driverId} in class ${classId}`);
      let runNumber = 1;
      for (const r of _entry.runs) {
        const disposition = toDisposition(r.disposition);
        const rawTimeMs = disposition === RunDisposition.CLEAN ? Math.round(rawSeconds(r) * 1000) : null;
        runsData.push({
          entryId,
          runNumber,
          rawTimeMs,
          cones: r.cones,
          disposition,
        });
        runNumber += 1;
      }
    }
    if (runsData.length > 0) {
      await tx.run.createMany({ data: runsData });
    }

    return {
      status: "ingested",
      event: { id: event.id, slug: event.slug, name: event.name },
      counts: {
        classes: classCodes.length,
        drivers: uniqueDriverIdentities.size,
        entries: dedupedEntriesData.length,
        runs: runsData.length,
      },
      sourceSha256: sha256,
    };
  });
}
