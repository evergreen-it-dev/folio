-- "Who may open what changed" — one NOTIFY, from the tables access is READ
-- from (server/access/roles.ts, server/shares.ts, server/publicSites.ts).
--
-- A collaboration socket is given its role once, when it connects. This signal
-- makes the server judge every open socket again (server/collabAccess.ts) after
-- any change that can take access away: a REST route, SCIM, group sync, a psql
-- session. A trigger cannot be forgotten by a code path added next year.
--
-- The payload is only {"schema": ...}: what changed is not said, because the
-- answer is always the same — ask the one role resolver again for the sockets
-- that are open. PostgreSQL folds identical notifications of a transaction into
-- one, so a bulk change costs one re-check. NOTIFY is delivered at COMMIT.
--
-- Row triggers, and only for changes that can TAKE something: a statement that
-- touches no row (group sync at a login, a repeated upsert with the same role)
-- says nothing, and neither does a new membership or grant, which can only add
-- (the highest of them wins). A new page restriction does take away.
-- Re-running the file is harmless.

-- The key of an open proposal for a NEW page now names its space (server/proposals.ts newPageKey), so that two spaces
-- never share one. Open ones are renamed, or their authors' next send would add a second proposal beside them.
UPDATE page_proposals
   SET dedupe_key = 'new:' || space_slug || ':' || substr(dedupe_key, 5)
 WHERE status = 'pending' AND page_id IS NULL
   AND left(dedupe_key, 4) = 'new:' AND left(dedupe_key, length(space_slug) + 5) <> 'new:' || space_slug || ':';

CREATE OR REPLACE FUNCTION folio_notify_access_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('folio_access_changed', json_build_object('schema', current_schema())::text);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS space_members_access_notify ON space_members;
CREATE TRIGGER space_members_access_notify
  AFTER DELETE ON space_members
  FOR EACH ROW
  EXECUTE PROCEDURE folio_notify_access_changed();
DROP TRIGGER IF EXISTS space_members_access_update_notify ON space_members;
CREATE TRIGGER space_members_access_update_notify
  AFTER UPDATE ON space_members
  FOR EACH ROW WHEN ((OLD.space_slug, OLD.user_id, OLD.role) IS DISTINCT FROM (NEW.space_slug, NEW.user_id, NEW.role))
  EXECUTE PROCEDURE folio_notify_access_changed();

DROP TRIGGER IF EXISTS space_group_roles_access_notify ON space_group_roles;
CREATE TRIGGER space_group_roles_access_notify
  AFTER DELETE ON space_group_roles
  FOR EACH ROW
  EXECUTE PROCEDURE folio_notify_access_changed();
DROP TRIGGER IF EXISTS space_group_roles_access_update_notify ON space_group_roles;
CREATE TRIGGER space_group_roles_access_update_notify
  AFTER UPDATE ON space_group_roles
  FOR EACH ROW WHEN ((OLD.space_slug, OLD.group_id, OLD.role) IS DISTINCT FROM (NEW.space_slug, NEW.group_id, NEW.role))
  EXECUTE PROCEDURE folio_notify_access_changed();

DROP TRIGGER IF EXISTS group_members_access_notify ON group_members;
CREATE TRIGGER group_members_access_notify
  AFTER DELETE ON group_members
  FOR EACH ROW
  EXECUTE PROCEDURE folio_notify_access_changed();
DROP TRIGGER IF EXISTS group_members_access_update_notify ON group_members;
CREATE TRIGGER group_members_access_update_notify
  AFTER UPDATE ON group_members
  FOR EACH ROW WHEN ((OLD.group_id, OLD.user_id) IS DISTINCT FROM (NEW.group_id, NEW.user_id))
  EXECUTE PROCEDURE folio_notify_access_changed();

DROP TRIGGER IF EXISTS page_access_grants_access_notify ON page_access_grants;
CREATE TRIGGER page_access_grants_access_notify
  AFTER DELETE ON page_access_grants
  FOR EACH ROW
  EXECUTE PROCEDURE folio_notify_access_changed();
DROP TRIGGER IF EXISTS page_access_grants_access_update_notify ON page_access_grants;
CREATE TRIGGER page_access_grants_access_update_notify
  AFTER UPDATE ON page_access_grants
  FOR EACH ROW WHEN ((OLD.page_id, OLD.user_id, OLD.group_id, OLD.role) IS DISTINCT FROM (NEW.page_id, NEW.user_id, NEW.group_id, NEW.role))
  EXECUTE PROCEDURE folio_notify_access_changed();

-- last_path and the like follow the file around and say nothing about who is let in.
DROP TRIGGER IF EXISTS page_access_access_notify ON page_access;
CREATE TRIGGER page_access_access_notify
  AFTER INSERT OR DELETE ON page_access
  FOR EACH ROW
  EXECUTE PROCEDURE folio_notify_access_changed();
DROP TRIGGER IF EXISTS page_access_access_update_notify ON page_access;
CREATE TRIGGER page_access_access_update_notify
  AFTER UPDATE ON page_access
  FOR EACH ROW WHEN ((OLD.page_id, OLD.owner_id) IS DISTINCT FROM (NEW.page_id, NEW.owner_id))
  EXECUTE PROCEDURE folio_notify_access_changed();

DROP TRIGGER IF EXISTS groups_access_notify ON groups;
CREATE TRIGGER groups_access_notify
  AFTER UPDATE OF archived_at ON groups
  FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
  EXECUTE PROCEDURE folio_notify_access_changed();

-- A new link takes nothing away.
DROP TRIGGER IF EXISTS share_links_access_notify ON share_links;
CREATE TRIGGER share_links_access_notify
  AFTER DELETE ON share_links
  FOR EACH ROW
  EXECUTE PROCEDURE folio_notify_access_changed();
DROP TRIGGER IF EXISTS share_links_access_update_notify ON share_links;
CREATE TRIGGER share_links_access_update_notify
  AFTER UPDATE ON share_links
  FOR EACH ROW WHEN ((OLD.page_id, OLD.revoked_at, OLD.include_children, OLD.mode) IS DISTINCT FROM (NEW.page_id, NEW.revoked_at, NEW.include_children, NEW.mode))
  EXECUTE PROCEDURE folio_notify_access_changed();

-- Of a space only its visibility is a source of access (the other publish settings are about downloads, the assistant and addresses).
DROP TRIGGER IF EXISTS spaces_access_notify ON spaces;
CREATE TRIGGER spaces_access_notify
  AFTER UPDATE OF visibility ON spaces
  FOR EACH ROW WHEN (OLD.visibility IS DISTINCT FROM NEW.visibility)
  EXECUTE PROCEDURE folio_notify_access_changed();

-- is_admin: an instance administrator may open `.agent/**`.
DROP TRIGGER IF EXISTS users_access_notify ON users;
CREATE TRIGGER users_access_notify
  AFTER UPDATE OF disabled, is_admin ON users
  FOR EACH ROW WHEN (OLD.disabled IS DISTINCT FROM NEW.disabled OR OLD.is_admin IS DISTINCT FROM NEW.is_admin)
  EXECUTE PROCEDURE folio_notify_access_changed();

-- A page moved (below a restricted page, out of a shared subtree, into .agent/ or _templates/). The WHEN keeps the
-- indexer's ordinary rewrites silent: it sets these columns on every upsert, mostly to what they were.
DROP TRIGGER IF EXISTS pages_index_access_notify ON pages_index;
CREATE TRIGGER pages_index_access_notify
  AFTER UPDATE OF path, space_slug, kind, is_index ON pages_index
  FOR EACH ROW WHEN ((OLD.path, OLD.space_slug, OLD.kind, OLD.is_index) IS DISTINCT FROM (NEW.path, NEW.space_slug, NEW.kind, NEW.is_index))
  EXECUTE PROCEDURE folio_notify_access_changed();
