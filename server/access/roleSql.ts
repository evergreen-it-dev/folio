/**
 * The SQL source of truth for "what role does a person have in a space" and
 * "which grant does a person hold on a restricted page". Every query that
 * enumerates members, readers, recipients or readable pages builds on these
 * fragments instead of spelling out `space_members` / `visibility IN (...)` /
 * `page_access_grants` itself: the search/index ACL (accessSql.ts), the
 * `/events` socket audience (auth/store.ts sessionsThatCanReadSpace), the
 * @mention list, page-access candidates, access-request recipients, the
 * page-restriction checks (closedPagesSql / notClosedSql: pageAccess.ts,
 * accessSql.ts, bases/query.ts).
 *
 * The TypeScript twin is access/roles.ts (resolveSpaceRole / resolvePageRole);
 * server/access/roles.test.ts runs random fixtures through both and requires
 * them to agree for every (user, space, page). A new SOURCE of a role is added
 * here (one more UNION ALL branch) and in roles.ts's loader — nowhere else.
 *
 * The rule (docs/spec-access.md §1–§5, §13):
 *  - a disabled user has no role anywhere;
 *  - a system user (the public visitor, migration 039) is only ever an implicit
 *    viewer of a `public` space — never a member, never via visibility
 *    `instance`;
 *  - everybody else: the highest of their direct `space_members` role, the
 *    roles of the active (not archived) groups they belong to
 *    (`space_group_roles` × `group_members`, migration 053) and the implicit
 *    `viewer` of an `instance` / `public` space;
 *  - no instance-admin bypass: `users.is_admin` is not a source;
 *  - a page is closed by its own `page_access` rule and by those of its
 *    restricted ancestors (stage 7, childPrefixSql): readable only for who
 *    passes every one of them (owner or grant), editable only with an editor
 *    grant (or ownership) on every one.
 *
 * This file imports nothing on purpose (auth/store.ts and others import it).
 */

/** `role` text -> 1..3, so the highest of several roles is `max(rank)`. */
function spaceRank(column: string): string {
  return `CASE ${column} WHEN 'admin' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END`;
}

/** 1..3 -> role text (NULL for an empty set). */
function spaceRoleOfRank(rank: string): string {
  return `(ARRAY['viewer', 'editor', 'admin'])[${rank}]`;
}

export interface RoleFilter {
  /** SQL expression for the user id (a `$n` placeholder, or an outer column like `u.id`). */
  user?: string;
  /** SQL expression for the space slug. */
  space?: string;
}

/**
 * A SELECT producing one row `(user_id uuid, space_slug text, role text)` per
 * (user, space) pair where the user has a role — the effective role, already
 * combined. `filter` narrows it inside every branch (so it stays an index
 * lookup); the expressions may reference outer query columns. Inner aliases
 * all start with `er_`, so an outer `u`, `m`, `s`, `p`, `sp` stays visible.
 */
export function effectiveRolesSql(filter: RoleFilter = {}): string {
  const userIs = (column: string) => (filter.user ? ` AND ${column} = ${filter.user}` : '');
  const spaceIs = (column: string) => (filter.space ? ` AND ${column} = ${filter.space}` : '');
  return `SELECT er_x.user_id, er_x.space_slug, ${spaceRoleOfRank('max(er_x.rank)')} AS role
      FROM (
        SELECT er_m.user_id, er_m.space_slug, ${spaceRank('er_m.role')} AS rank, false AS sys
          FROM space_members er_m
         WHERE true${userIs('er_m.user_id')}${spaceIs('er_m.space_slug')}
        UNION ALL
        SELECT er_gm.user_id, er_gr.space_slug, ${spaceRank('er_gr.role')}, false
          FROM space_group_roles er_gr
          JOIN groups er_g ON er_g.id = er_gr.group_id AND er_g.archived_at IS NULL
          JOIN group_members er_gm ON er_gm.group_id = er_gr.group_id
         WHERE true${userIs('er_gm.user_id')}${spaceIs('er_gr.space_slug')}
        UNION ALL
        SELECT er_iu.id, er_isp.slug, 1, false
          FROM users er_iu
          JOIN spaces er_isp ON er_isp.visibility IN ('instance', 'public')
         WHERE NOT er_iu.is_system${userIs('er_iu.id')}${spaceIs('er_isp.slug')}
        UNION ALL
        SELECT er_su.id, er_ssp.slug, 1, true
          FROM users er_su
          JOIN spaces er_ssp ON er_ssp.visibility = 'public'
         WHERE er_su.is_system${userIs('er_su.id')}${spaceIs('er_ssp.slug')}
      ) er_x
      JOIN users er_u ON er_u.id = er_x.user_id AND NOT er_u.disabled AND er_u.is_system = er_x.sys
     GROUP BY er_x.user_id, er_x.space_slug`;
}

/** Scalar SQL expression: the effective role of `user` in `space` ('viewer' | 'editor' | 'admin'), NULL for none. */
export function spaceRoleSql(user: string, space: string): string {
  return `(SELECT er_r.role FROM (${effectiveRolesSql({ user, space })}) er_r)`;
}

/** SQL for the set of space slugs where `user` has a role (at least `minRole` when given) — for `slug IN (...)`. Uncorrelated when `user` is a placeholder, so Postgres evaluates it once. */
export function spacesWithRoleSql(user: string, minRole?: 'editor' | 'admin'): string {
  const where = minRole === 'admin' ? ` WHERE er_r.role = 'admin'` : minRole === 'editor' ? ` WHERE er_r.role IN ('editor', 'admin')` : '';
  return `SELECT er_r.space_slug FROM (${effectiveRolesSql({ user })}) er_r${where}`;
}

/**
 * SQL condition: group `group` "is in" space `space` — it holds a role there,
 * or the space is open to the whole instance. The group twin of "a grantee
 * must be a member of the space": a page grant to a group counts only while
 * this holds (and pageAccess.setAccess refuses to create one otherwise).
 */
export function groupInSpaceSql(group: string, space: string): string {
  return `(EXISTS (SELECT 1 FROM space_group_roles gis_r WHERE gis_r.space_slug = ${space} AND gis_r.group_id = ${group})
      OR EXISTS (SELECT 1 FROM spaces gis_s WHERE gis_s.slug = ${space} AND gis_s.visibility IN ('instance', 'public')))`;
}

/**
 * A SELECT of the ids of the restricted pages `user` holds a page-level grant
 * on — their own, or one of an active group they belong to that is in the
 * page's space (groupInSpaceSql); with `minRole: 'editor'` only editor grants.
 * Ownership is not a grant (callers check `page_access.owner_id` themselves),
 * and a grant means something only together with a space role — callers gate
 * on that too.
 */
export function grantedPagesSql(user: string, minRole?: 'editor'): string {
  const role = (alias: string) => (minRole === 'editor' ? ` AND ${alias}.role = 'editor'` : '');
  return `SELECT pg_g.page_id FROM page_access_grants pg_g WHERE pg_g.user_id = ${user}${role('pg_g')}
      UNION ALL
      SELECT pg_gg.page_id
        FROM page_access_grants pg_gg
        JOIN group_members pg_gm ON pg_gm.group_id = pg_gg.group_id AND pg_gm.user_id = ${user}
        JOIN groups pg_grp ON pg_grp.id = pg_gg.group_id AND pg_grp.archived_at IS NULL
        JOIN page_access pg_a ON pg_a.page_id = pg_gg.page_id
        LEFT JOIN pages_index pg_p ON pg_p.id = pg_gg.page_id
       WHERE pg_gg.group_id IS NOT NULL${role('pg_gg')} AND ${groupInSpaceSql('pg_gg.group_id', 'COALESCE(pg_p.space_slug, pg_a.space_slug)')}`;
}

// ---------------------------------------------------------------------------
// Inherited page restrictions (docs/spec-access.md §13, stage 7)
// ---------------------------------------------------------------------------

/**
 * Length of the page-file suffix `relPathStem` strips for each page kind
 * (storage.ts relPathStem; access/pageTree.ts childPrefixOf is the TypeScript
 * twin and pageTree.test.ts checks all three agree). A kind always comes from
 * its file's suffix (storage.ts pageFileKind), so a fixed length per kind is
 * exact. `doc` is the ELSE branch: 3 for `.md`, 4 for `.mdx`.
 */
const KIND_SUFFIX_LENGTH: ReadonlyArray<[string, number]> = [
  ['board', '.excalidraw.svg'.length],
  ['table', '.table.md'.length],
  ['form', '.form.md'.length],
  ['pdf', '.pdf'.length],
  ['canvas', '.canvas'.length],
  ['base', '.base'.length],
  ['artifact', '.artifact'.length],
  ['office', '.docx'.length],
];

/**
 * SQL expression: the folder prefix (`dir/`, with the trailing slash) whose
 * contents are the CHILDREN of the `pages_index` row aliased `alias` — the same
 * two page shapes storage.getTree / getSubtree model:
 *  - a directory index (index.md, or README.md without one): its own folder.
 *    A README.md that an index.md has replaced keeps its folder: adding a file
 *    beside a restricted page must not open what that page closed;
 *  - any other page `X.<ext>`: the same-named folder `X/` next to it.
 * NULL for the space's root index page: it stands for the space itself (the
 * sidebar unwraps it; only deleteSpace removes it), so its restriction covers
 * that one page only — the space as a whole is closed by membership.
 * Path-derived on purpose (no stored closure to keep in sync): a move, rename,
 * git sync or trash restore changes the path, and the inheritance follows.
 */
export function childPrefixSql(alias: string): string {
  const suffix = `CASE ${alias}.kind ${KIND_SUFFIX_LENGTH.map(([kind, length]) => `WHEN '${kind}' THEN ${length}`).join(' ')} ELSE CASE WHEN lower(right(${alias}.path, 4)) = '.mdx' THEN 4 ELSE 3 END END`;
  return `(CASE WHEN ${alias}.is_index OR ${alias}.path LIKE '%/README.md' OR ${alias}.path LIKE '%/README.mdx'
              THEN CASE WHEN strpos(${alias}.path, '/') = 0 THEN NULL
                        ELSE left(${alias}.path, length(${alias}.path) - strpos(reverse(${alias}.path), '/') + 1) END
              ELSE left(${alias}.path, length(${alias}.path) - ${suffix}) || '/' END)`;
}

/**
 * childPrefixSql for a rule whose page has no index row (scan-ignored, taken
 * away by a sync): the last known path (`column`) is all there is. The root's
 * index.md closes nothing below it, as when it is indexed. A root README.md may
 * have been an ordinary page, so its same-named folder stays closed.
 */
function lastPrefixSql(column: string): string {
  return `(CASE WHEN ${column} ~ '^index[.]mdx?$' THEN NULL
              WHEN ${column} ~ '/(index|README)[.]mdx?$' THEN regexp_replace(${column}, '[^/]+$', '')
              ELSE regexp_replace(${column}, '([.]excalidraw[.]svg|[.]table[.]md|[.]form[.]md|[.][^./]+)$', '', 'i') || '/' END)`;
}

/** The folder a rule (`page_access` row `rule`) closes: `prefix`, or NULL for one that closes its page only (migration 092). */
export function rulePrefixSql(rule: string, prefix: string): string {
  return `(CASE WHEN ${rule}.page_only THEN NULL ELSE ${prefix} END)`;
}

/**
 * A SELECT of every restriction and the place it closes: `(page_id, owner_id,
 * indexed, space_slug, title, path, prefix)`, `prefix` as in childPrefixSql. A
 * rule outlives the index row of its page (migration 076) and goes on closing
 * the folder at the path the page last had, unless another page holds that path
 * now: then it says nothing about that place (as in fileAccess.ts
 * unindexedRestrictedIds).
 * With `over` (an expression for a page path) only the rules that may close that path: a cheap test on the path the
 * rule remembers, so that a page being opened does not look every rule of the instance up in the index. The database
 * keeps `last_path` equal to the path of the index row (the triggers of migration 077). The test lets through more than
 * the folder does, and the caller compares `prefix` all the same.
 */
export function restrictedPlacesSql(over?: string): string {
  // The folder a rule closes begins like its path up to the first dot, or is the folder of an index page.
  const mayClose = over ? `
         AND (rp_a.last_path IS NULL OR starts_with(${over}, split_part(rp_a.last_path, '.', 1)) OR rp_a.last_path LIKE '%/index.%' OR rp_a.last_path LIKE '%/README.%')` : '';
  // Two branches of plain joins: one LEFT JOIN with an OR hides the row counts from the planner, and the page lists get slow.
  return `SELECT rp_a.page_id, rp_a.owner_id, true AS indexed, rp_p.space_slug, rp_p.title, rp_p.path, ${rulePrefixSql('rp_a', childPrefixSql('rp_p'))} AS prefix
        FROM page_access rp_a
        JOIN pages_index rp_p ON rp_p.id = rp_a.page_id${mayClose}
      UNION ALL
      SELECT rp_a.page_id, rp_a.owner_id, false, rp_a.space_slug, regexp_replace(rp_a.last_path, '^.*/', ''), rp_a.last_path, ${rulePrefixSql('rp_a', lastPrefixSql('rp_a.last_path'))}
        FROM page_access rp_a
       WHERE NOT EXISTS (SELECT 1 FROM pages_index rp_p WHERE rp_p.id = rp_a.page_id)
         AND NOT EXISTS (SELECT 1 FROM pages_index rp_h WHERE rp_h.space_slug = rp_a.space_slug AND rp_h.path = rp_a.last_path)${mayClose}`;
}

export interface RestrictionFilter {
  /** Only the rules this user does NOT pass (SQL expression for the user id); every rule when omitted. */
  user?: string;
  /** With `user`: a rule is passed only by its owner or an EDITOR grant. */
  minRole?: 'editor';
  /** Only rules of pages in this space (SQL expression for the slug). */
  space?: string;
  /** Leave out the rules this page (an id expression) is under itself. */
  notOver?: string;
}

/**
 * A SELECT of the ids of every page that the restricted pages selected by
 * `filter` close: the restricted page itself (while it is indexed) and every page below it
 * (childPrefixSql — inheritance: a child of a restricted page is restricted
 * too). With `filter.user` only the rules that user does not pass count, so
 * the result is exactly the pages page access hides from them (or, with
 * `minRole: 'editor'`, the pages they cannot edit); "passing" a rule is being
 * its owner or holding a grant (grantedPagesSql) — the TypeScript twin is
 * roles.ts resolvePageRole over the chain loadPageRoleSources returns.
 * The space role is NOT checked here — callers gate on it as before.
 *
 * Per row, use notClosedSql (evaluated once per query, then a hashed lookup);
 * alone, it is a set to join or scan. The rules are few (page_access rows),
 * each one's descendants are a range scan of pages_index_path_prefix_idx
 * (migration 050: `path >= 'd/' AND path < 'd0'` in the "C" collation is
 * exactly the prefix `d/`). OFFSET 0 keeps it one range scan per rule: merged,
 * the planner may join on the space alone and compare every rule with every page.
 */
export function closedPagesSql(filter: RestrictionFilter = {}): string {
  const conditions: string[] = [];
  if (filter.user) {
    conditions.push(`cl_a.owner_id <> ${filter.user}`);
    conditions.push(`cl_a.page_id NOT IN (${grantedPagesSql(filter.user, filter.minRole)})`);
  }
  if (filter.space) conditions.push(`cl_a.space_slug = ${filter.space}`);
  if (filter.notOver) conditions.push(`cl_a.page_id NOT IN (SELECT cl_o.page_id FROM (${restrictionChainSql(filter.notOver)}) cl_o)`);
  return `WITH cl_rule AS (
        SELECT cl_a.page_id AS id, cl_a.indexed, cl_a.space_slug, cl_a.prefix
          FROM (${restrictedPlacesSql()}) cl_a
         WHERE ${conditions.length > 0 ? conditions.join(' AND ') : 'true'}
      )
      SELECT cl_rule.id FROM cl_rule WHERE cl_rule.indexed
      UNION
      SELECT cl_b.id
        FROM cl_rule
       CROSS JOIN LATERAL (
         SELECT cl_d.id FROM pages_index cl_d
          WHERE cl_d.space_slug = cl_rule.space_slug
            AND (cl_d.path COLLATE "C") >= (cl_rule.prefix COLLATE "C")
            AND (cl_d.path COLLATE "C") < ((left(cl_rule.prefix, -1) || '0') COLLATE "C")
         OFFSET 0) cl_b
       WHERE cl_rule.prefix IS NOT NULL`;
}

/**
 * SQL condition: the page `pageId` (an id expression) is not closed by `filter`
 * (closedPagesSql). It runs per row of page lists (graph, search, bases, the
 * index reads), so it must be ONE hashed lookup per row whatever the planner
 * believes about page_access: the set is computed once into an array (an
 * InitPlan) and unnested, which the planner estimates at a handful of rows and
 * therefore always hashes. A plain `NOT IN (closedPagesSql)` is hashed only
 * when the estimate fits in work_mem — with page_access not yet analyzed it
 * did not, and the set was recomputed for every row (seconds on 5k pages).
 */
export function notClosedSql(pageId: string, filter: RestrictionFilter = {}): string {
  return `(${pageId} NOT IN (SELECT unnest(ARRAY(${closedPagesSql(filter)}))))`;
}

/**
 * A SELECT of the restrictions page `page` (an id expression) is under — its
 * own `page_access` row and those of its restricted ancestors (childPrefixSql)
 * — as `(page_id, owner_id, title, path, space_slug, prefix)` of the restricted
 * page (restrictedPlacesSql). Driven from page_access, which is small. The
 * single-page twin of closedPagesSql.
 */
export function restrictionChainSql(page: string): string {
  // The page's own row is read in scalar subqueries, each once: a join would keep the path out of the scan of the rules.
  const own = (column: string): string => `(SELECT rc_t.${column} FROM pages_index rc_t WHERE rc_t.id = ${page})`;
  return `SELECT rc_a.page_id, rc_a.owner_id, rc_a.title, rc_a.path, rc_a.space_slug, rc_a.prefix
       FROM (${restrictedPlacesSql(own('path'))}) rc_a
      WHERE rc_a.space_slug = ${own('space_slug')}
        AND (rc_a.page_id = ${page} OR starts_with(${own('path')}, rc_a.prefix))`;
}
