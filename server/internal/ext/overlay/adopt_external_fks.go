package overlay

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

const softenedFKMetaTable = "_fdbase_softened_fks"

func pgFKActionClause(code string) string {
	switch strings.TrimSpace(code) {
	case "c":
		return "CASCADE"
	case "n":
		return "SET NULL"
	case "d":
		return "SET DEFAULT"
	case "r":
		return "RESTRICT"
	default:
		return "NO ACTION"
	}
}

func persistSoftenedFKMetadataTx(
	ctx context.Context,
	tx pgx.Tx,
	targetSchema, pluginSlug string,
	fks []CrossSchemaFKInfo,
) error {
	if len(fks) == 0 {
		return nil
	}
	schemaIdent := pgx.Identifier{targetSchema}.Sanitize()
	metaIdent := pgx.Identifier{softenedFKMetaTable}.Sanitize()
	createSQL := fmt.Sprintf(`
		CREATE TABLE IF NOT EXISTS %s.%s (
			plugin_slug     TEXT NOT NULL,
			constraint_name TEXT NOT NULL,
			direction       TEXT NOT NULL,
			src_schema      TEXT NOT NULL,
			src_table       TEXT NOT NULL,
			src_cols        TEXT[] NOT NULL,
			ref_schema      TEXT NOT NULL,
			ref_table       TEXT NOT NULL,
			ref_cols        TEXT[] NOT NULL,
			update_action   TEXT NOT NULL DEFAULT 'a',
			delete_action   TEXT NOT NULL DEFAULT 'a',
			softened_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			PRIMARY KEY (plugin_slug, src_table, constraint_name)
		)
	`, schemaIdent, metaIdent)
	if _, err := tx.Exec(ctx, createSQL); err != nil {
		return fmt.Errorf("overlay: ensure %s.%s: %w", targetSchema, softenedFKMetaTable, err)
	}

	upsertSQL := fmt.Sprintf(`
		INSERT INTO %s.%s (
			plugin_slug, constraint_name, direction,
			src_schema, src_table, src_cols,
			ref_schema, ref_table, ref_cols,
			update_action, delete_action, softened_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
		ON CONFLICT (plugin_slug, src_table, constraint_name) DO UPDATE
		SET direction     = EXCLUDED.direction,
		    src_schema    = EXCLUDED.src_schema,
		    src_cols      = EXCLUDED.src_cols,
		    ref_schema    = EXCLUDED.ref_schema,
		    ref_table     = EXCLUDED.ref_table,
		    ref_cols      = EXCLUDED.ref_cols,
		    update_action = EXCLUDED.update_action,
		    delete_action = EXCLUDED.delete_action,
		    softened_at   = NOW()
	`, schemaIdent, metaIdent)

	for _, fk := range fks {
		if len(fk.Columns) == 0 || len(fk.RefColumns) == 0 {
			continue
		}
		upd := fk.UpdateAction
		if upd == "" {
			upd = "a"
		}
		del := fk.DeleteAction
		if del == "" {
			del = "a"
		}
		if _, err := tx.Exec(
			ctx,
			upsertSQL,
			pluginSlug,
			fk.ConstraintName,
			fk.Direction,
			fk.SourceSchema,
			fk.SourceTable,
			fk.Columns,
			fk.RefSchema,
			fk.RefTable,
			fk.RefColumns,
			upd,
			del,
		); err != nil {
			return fmt.Errorf("overlay: record softened FK %s: %w", fk.ConstraintName, err)
		}
	}
	return nil
}

// transferAdoptedTableAndSequencesOwnerTx transfers DDL ownership of an adopted table and its
// owned SERIAL/IDENTITY sequences to `role_app_<slug>` so the out-of-process sidecar can execute
// `CREATE INDEX`, `ALTER TABLE`, and schema migrations without `must be owner of table` errors,
// while preserving `SELECT, REFERENCES` read access for the host `current_user` (`pg_dump`).
func transferAdoptedTableAndSequencesOwnerTx(
	ctx context.Context,
	tx pgx.Tx,
	schemaName, tableName, roleName string,
) error {
	schemaIdent := pgx.Identifier{schemaName}.Sanitize()
	tblIdent := pgx.Identifier{tableName}.Sanitize()
	roleIdent := pgx.Identifier{roleName}.Sanitize()

	rows, err := tx.Query(ctx, `
		SELECT sn.nspname, sc.relname
		FROM pg_class sc
		JOIN pg_namespace sn ON sn.oid = sc.relnamespace
		JOIN pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a', 'i')
		JOIN pg_class tc ON tc.oid = d.refobjid
		JOIN pg_namespace tn ON tn.oid = tc.relnamespace
		WHERE sc.relkind = 'S'
		  AND tn.nspname = $1
		  AND tc.relname = $2
	`, schemaName, tableName)
	if err != nil {
		return fmt.Errorf("overlay: list owned sequences for %s.%s: %w", schemaName, tableName, err)
	}
	type seqInfo struct {
		schema string
		name   string
	}
	var seqs []seqInfo
	for rows.Next() {
		var s seqInfo
		if err := rows.Scan(&s.schema, &s.name); err != nil {
			rows.Close()
			return err
		}
		seqs = append(seqs, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	var seqStmts strings.Builder
	for _, s := range seqs {
		seqIdent := pgx.Identifier{s.name}.Sanitize()
		curSeqSchema := pgx.Identifier{s.schema}.Sanitize()
		if s.schema != schemaName {
			fmt.Fprintf(&seqStmts, "ALTER SEQUENCE %s.%s SET SCHEMA %s;\n", curSeqSchema, seqIdent, schemaIdent)
		}
		fmt.Fprintf(&seqStmts, "ALTER SEQUENCE %s.%s OWNER TO %s;\n", schemaIdent, seqIdent, roleIdent)
		fmt.Fprintf(&seqStmts, "EXECUTE format('GRANT SELECT, USAGE ON SEQUENCE %s.%s TO %%I', current_user);\n", schemaIdent, seqIdent)
	}

	ownerDO := fmt.Sprintf(`
		DO $fdbase_adopt_own$
		DECLARE
			granted_temp BOOLEAN := FALSE;
		BEGIN
			IF current_user <> '%s' AND NOT pg_has_role(current_user, '%s', 'MEMBER') THEN
				BEGIN
					EXECUTE format('GRANT %%I TO %%I', '%s', current_user);
					granted_temp := TRUE;
				EXCEPTION WHEN insufficient_privilege THEN
					granted_temp := FALSE;
				END;
			END IF;
			ALTER TABLE %s.%s OWNER TO %s;
			%s
			EXECUTE format('GRANT SELECT, REFERENCES ON TABLE %s.%s TO %%I', current_user);
			IF granted_temp THEN
				BEGIN
					EXECUTE format('REVOKE %%I FROM %%I', '%s', current_user);
				EXCEPTION WHEN insufficient_privilege THEN
					NULL;
				END;
			END IF;
		END
		$fdbase_adopt_own$;
	`, roleName, roleName, roleName, schemaIdent, tblIdent, roleIdent, seqStmts.String(), schemaIdent, tblIdent, roleName)

	if _, err := tx.Exec(ctx, ownerDO); err != nil {
		return fmt.Errorf("overlay: transfer ownership of %s.%s to %s: %w", schemaName, tableName, roleName, err)
	}
	return nil
}

// restoreRolledBackTableOwnerTx reclaims table and owned sequence DDL ownership back to the host
// `current_user` when rolling an adopted table back into `public`.
func restoreRolledBackTableOwnerTx(
	ctx context.Context,
	tx pgx.Tx,
	schemaName, tableName, roleName string,
	roleExists bool,
) error {
	schemaIdent := pgx.Identifier{schemaName}.Sanitize()
	tblIdent := pgx.Identifier{tableName}.Sanitize()

	rows, err := tx.Query(ctx, `
		SELECT sn.nspname, sc.relname
		FROM pg_class sc
		JOIN pg_namespace sn ON sn.oid = sc.relnamespace
		JOIN pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a', 'i')
		JOIN pg_class tc ON tc.oid = d.refobjid
		JOIN pg_namespace tn ON tn.oid = tc.relnamespace
		WHERE sc.relkind = 'S'
		  AND tn.nspname = $1
		  AND tc.relname = $2
	`, schemaName, tableName)
	if err != nil {
		return fmt.Errorf("overlay: list owned sequences for rollback %s.%s: %w", schemaName, tableName, err)
	}
	type seqInfo struct {
		schema string
		name   string
	}
	var seqs []seqInfo
	for rows.Next() {
		var s seqInfo
		if err := rows.Scan(&s.schema, &s.name); err != nil {
			rows.Close()
			return err
		}
		seqs = append(seqs, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	var seqStmts strings.Builder
	for _, s := range seqs {
		seqIdent := pgx.Identifier{s.name}.Sanitize()
		curSeqSchema := pgx.Identifier{s.schema}.Sanitize()
		if s.schema != schemaName {
			fmt.Fprintf(&seqStmts, "ALTER SEQUENCE %s.%s SET SCHEMA %s;\n", curSeqSchema, seqIdent, schemaIdent)
		}
		fmt.Fprintf(&seqStmts, "EXECUTE format('ALTER SEQUENCE %s.%s OWNER TO %%I', current_user);\n", schemaIdent, seqIdent)
	}

	reclaimDO := fmt.Sprintf(`
		DO $fdbase_rb_own$
		DECLARE
			granted_temp BOOLEAN := FALSE;
		BEGIN
			IF %t AND current_user <> '%s' AND NOT pg_has_role(current_user, '%s', 'MEMBER') THEN
				BEGIN
					EXECUTE format('GRANT %%I TO %%I', '%s', current_user);
					granted_temp := TRUE;
				EXCEPTION WHEN insufficient_privilege THEN
					granted_temp := FALSE;
				END;
			END IF;
			EXECUTE format('ALTER TABLE %s.%s OWNER TO %%I', current_user);
			%s
			IF granted_temp THEN
				BEGIN
					EXECUTE format('REVOKE %%I FROM %%I', '%s', current_user);
				EXCEPTION WHEN insufficient_privilege THEN
					NULL;
				END;
			END IF;
		END
		$fdbase_rb_own$;
	`, roleExists, roleName, roleName, roleName, schemaIdent, tblIdent, seqStmts.String(), roleName)

	if _, err := tx.Exec(ctx, reclaimDO); err != nil {
		return fmt.Errorf("overlay: restore ownership of %s.%s to current_user: %w", schemaName, tableName, err)
	}
	return nil
}

// restoreSoftenedFKsOnRollbackTx idempotently reconstructs previously softened cross-schema FKs
// once adopted tables have been returned to `public`.
func restoreSoftenedFKsOnRollbackTx(ctx context.Context, tx pgx.Tx, targetSchema, pluginSlug string) error {
	hasMeta, err := relationExistsInSchema(ctx, tx, targetSchema, softenedFKMetaTable)
	if err != nil || !hasMeta {
		return err
	}
	schemaIdent := pgx.Identifier{targetSchema}.Sanitize()
	metaIdent := pgx.Identifier{softenedFKMetaTable}.Sanitize()

	rows, err := tx.Query(ctx, fmt.Sprintf(`
		SELECT constraint_name, src_table, src_cols, ref_table, ref_cols, update_action, delete_action
		FROM %s.%s
		WHERE plugin_slug = $1
		ORDER BY src_table ASC, constraint_name ASC
	`, schemaIdent, metaIdent), pluginSlug)
	if err != nil {
		return fmt.Errorf("overlay: read softened FK metadata in %s: %w", targetSchema, err)
	}
	type savedFK struct {
		conName      string
		srcTable     string
		srcCols      []string
		refTable     string
		refCols      []string
		updateAction string
		deleteAction string
	}
	var saved []savedFK
	for rows.Next() {
		var item savedFK
		if err := rows.Scan(
			&item.conName,
			&item.srcTable,
			&item.srcCols,
			&item.refTable,
			&item.refCols,
			&item.updateAction,
			&item.deleteAction,
		); err != nil {
			rows.Close()
			return err
		}
		saved = append(saved, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	for i, item := range saved {
		if len(item.srcCols) == 0 || len(item.refCols) == 0 {
			continue
		}
		srcInPublic, err := relationExistsInSchema(ctx, tx, "public", item.srcTable)
		if err != nil || !srcInPublic {
			continue
		}
		refInPublic, err := relationExistsInSchema(ctx, tx, "public", item.refTable)
		if err != nil || !refInPublic {
			continue
		}
		var conExists bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1
				FROM pg_constraint c
				JOIN pg_class cl ON cl.oid = c.conrelid
				JOIN pg_namespace n ON n.oid = cl.relnamespace
				WHERE n.nspname = 'public'
				  AND cl.relname = $1
				  AND c.conname = $2
			)
		`, item.srcTable, item.conName).Scan(&conExists); err != nil {
			return err
		}
		if !conExists {
			srcColIdents := make([]string, len(item.srcCols))
			for j, col := range item.srcCols {
				srcColIdents[j] = pgx.Identifier{col}.Sanitize()
			}
			refColIdents := make([]string, len(item.refCols))
			for j, col := range item.refCols {
				refColIdents[j] = pgx.Identifier{col}.Sanitize()
			}
			addSQL := fmt.Sprintf(
				`ALTER TABLE public.%s ADD CONSTRAINT %s FOREIGN KEY (%s) REFERENCES public.%s (%s) ON UPDATE %s ON DELETE %s NOT VALID`,
				pgx.Identifier{item.srcTable}.Sanitize(),
				pgx.Identifier{item.conName}.Sanitize(),
				strings.Join(srcColIdents, ", "),
				pgx.Identifier{item.refTable}.Sanitize(),
				strings.Join(refColIdents, ", "),
				pgFKActionClause(item.updateAction),
				pgFKActionClause(item.deleteAction),
			)
			if _, err := tx.Exec(ctx, addSQL); err != nil {
				return fmt.Errorf("overlay: restore FK %s on public.%s: %w", item.conName, item.srcTable, err)
			}
			spName := fmt.Sprintf("sp_validate_fk_%d", i)
			if _, spErr := tx.Exec(ctx, "SAVEPOINT "+spName); spErr == nil {
				valSQL := fmt.Sprintf(
					`ALTER TABLE public.%s VALIDATE CONSTRAINT %s`,
					pgx.Identifier{item.srcTable}.Sanitize(),
					pgx.Identifier{item.conName}.Sanitize(),
				)
				if _, valErr := tx.Exec(ctx, valSQL); valErr != nil {
					_, _ = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT "+spName)
				}
				_, _ = tx.Exec(ctx, "RELEASE SAVEPOINT "+spName)
			}
		}
		_, _ = tx.Exec(
			ctx,
			fmt.Sprintf(`DELETE FROM %s.%s WHERE plugin_slug = $1 AND src_table = $2 AND constraint_name = $3`, schemaIdent, metaIdent),
			pluginSlug,
			item.srcTable,
			item.conName,
		)
	}
	return nil
}
